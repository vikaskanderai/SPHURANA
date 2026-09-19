import net from "node:net";
import dns from "node:dns";
import os from "node:os";
import pkg from "pg";
import { guardClientErrors } from "./pgErrorGuard.js";

const { Client } = pkg;

const MAX_HOSTS = 1024; // safety cap in case an interface reports an unexpectedly large netmask
const PORT_PROBE_TIMEOUT_MS = 300;
const PG_VERIFY_TIMEOUT_MS = 800;
const CONCURRENCY = 40;
// Two Postgres instances can't share a port, so multiple local instances
// (different major versions, a Dockerized one alongside a native one, etc.)
// are common and each needs its own port — 5432 is just the first taken.
export const DEFAULT_PORTS = [5432, 5433, 5434, 5435];

function ipToInt(ip) {
  return ip.split(".").reduce((acc, octet) => (acc << 8) + Number(octet), 0) >>> 0;
}

function intToIp(int) {
  return [24, 16, 8, 0].map(shift => (int >>> shift) & 255).join(".");
}

/**
 * Local IPv4 subnets worth scanning — one per non-internal interface, with
 * the usable host range (network/broadcast addresses excluded).
 */
export function getScanTargets() {
  const interfaces = Object.values(os.networkInterfaces());
  const targets = [];

  for (const addrs of interfaces) {
    for (const addr of addrs) {
      if (addr.family !== "IPv4" || addr.internal) continue;
      const ipInt = ipToInt(addr.address);
      const maskInt = ipToInt(addr.netmask);
      const networkInt = ipInt & maskInt;
      const broadcastInt = networkInt | (~maskInt >>> 0);
      const hostCount = broadcastInt - networkInt - 1;
      if (hostCount <= 0 || hostCount > MAX_HOSTS) continue;

      const hosts = [];
      for (let i = networkInt + 1; i < broadcastInt; i++) {
        hosts.push(intToIp(i)); // includes our own address — a Postgres bound to 0.0.0.0 is reachable here too
      }
      targets.push({ cidr: `${intToIp(networkInt)}/${maskToPrefixLength(maskInt)}`, hosts });
    }
  }
  return targets;
}

function maskToPrefixLength(maskInt) {
  return (maskInt.toString(2).match(/1/g) || []).length;
}

function getOwnIPv4Addresses() {
  const own = new Set();
  for (const addrs of Object.values(os.networkInterfaces())) {
    for (const addr of addrs) {
      if (addr.family === "IPv4" && !addr.internal) own.add(addr.address);
    }
  }
  return own;
}

function probeTcpPort(host, port, timeoutMs) {
  return new Promise(resolve => {
    const socket = new net.Socket();
    let done = false;
    const finish = (result) => {
      if (done) return;
      done = true;
      socket.destroy();
      resolve(result);
    };
    socket.setTimeout(timeoutMs);
    socket.once("connect", () => finish(true));
    socket.once("timeout", () => finish(false));
    socket.once("error", () => finish(false));
    socket.connect(port, host);
  });
}

/**
 * A raw open TCP port doesn't prove it's Postgres — anything could be
 * listening there. Attempting a real connection with bogus credentials does:
 * a genuine Postgres server replies with an authentication error (a specific
 * wire-protocol response), while anything else either resets the connection,
 * times out, or fails at the TCP/TLS layer with no such reply.
 */
async function verifyPostgres(host, port) {
  // Guarded like every other pg client/pool in the codebase. This one probes
  // arbitrary LAN hosts that owe us nothing — firewalls, IDS appliances and
  // printers all routinely accept a connection and then reset it — and the
  // race below can abandon this client while it's still live, leaving windows
  // where no promise is pending to absorb a socket error. A pg Client has
  // zero 'error' listeners of its own, so an error arriving in one of those
  // windows is an uncaught exception that takes the whole process down, not
  // a failed probe.
  const client = guardClientErrors(new Client({
    host, port,
    user: "sphurana_probe_nonexistent_role",
    // Must be non-empty: pg's SASL/SCRAM client rejects an empty-string
    // password locally before ever contacting the server, which would
    // misclassify every real Postgres server as unconfirmed.
    password: "sphurana_probe_bogus_password",
    database: "postgres",
    connectionTimeoutMillis: PG_VERIFY_TIMEOUT_MS,
  }), `scan ${host}:${port}`);
  const verify = (async () => {
    try {
      await client.connect();
      return true; // connected outright (no auth required) — definitely Postgres
    } catch (err) {
      // A real Postgres SQLSTATE error code is exactly 5 chars (e.g. 28P01
      // "password authentication failed", 28000 "invalid authorization").
      // Anything else (ECONNREFUSED, ETIMEDOUT, protocol garbage, or a
      // client-side SASL error from something that merely accepted the TCP
      // connection without speaking Postgres) isn't a real Postgres server.
      return typeof err.code === "string" && /^[0-9A-Z]{5}$/.test(err.code);
    } finally {
      await client.end().catch(() => {});
    }
  })();
  // connectionTimeoutMillis only bounds the initial TCP connect — a service
  // that accepts the connection but never sends a valid reply can otherwise
  // hang indefinitely waiting for a handshake that will never arrive.
  const timeout = new Promise(resolve => setTimeout(() => resolve(false), PG_VERIFY_TIMEOUT_MS * 2));
  return Promise.race([verify, timeout]);
}

async function withConcurrency(items, limit, worker) {
  const results = [];
  let i = 0;
  async function runOne() {
    while (i < items.length) {
      const idx = i++;
      results[idx] = await worker(items[idx], idx);
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, runOne));
  return results;
}

async function reverseDns(ip) {
  try {
    const names = await dns.promises.reverse(ip);
    return names[0] ?? null;
  } catch {
    return null;
  }
}

/**
 * Postgres bound only to localhost (`listen_addresses = 'localhost'`, a very
 * common default for a dev instance running on the same machine as Sphurana)
 * is never reachable via a LAN subnet sweep — the loopback interface has no
 * meaningful "subnet" to enumerate. Checked as an explicit single host instead.
 */
async function scanLoopback(port) {
  const open = await probeTcpPort("127.0.0.1", port, PORT_PROBE_TIMEOUT_MS);
  if (!open) return null;
  const isPostgres = await verifyPostgres("127.0.0.1", port);
  return isPostgres ? { host: "127.0.0.1", port, hostname: "localhost (this machine)", cidr: "loopback" } : null;
}

/**
 * Scans every local subnet for reachable Postgres servers across the given
 * ports. Two stages: a fast raw TCP connect sweep across every (host, port)
 * pair, then a Postgres-handshake verification only on the (typically tiny)
 * set that had a port open, plus a best-effort reverse DNS lookup for a name.
 */
/**
 * A Postgres reachable via our own LAN IP is the same physical server as
 * the loopback hit on the same port — showing both is confusing duplication,
 * not two databases. Keep the LAN one (it additionally proves the server is
 * reachable from *other* machines, which loopback alone doesn't) and drop
 * the redundant loopback entry. If there's no LAN hit (Postgres bound to
 * localhost only), the loopback entry is the only way in and stays.
 *
 * Pulled out of scanForPostgres as its own function (taking `ownAddresses`
 * as a plain Set rather than calling getOwnIPv4Addresses() itself) so this
 * merge logic can be exercised with made-up hit lists and IP sets in a unit
 * test, without needing a real multi-interface network to produce them.
 */
export function dedupeSelfHits(results, ownAddresses) {
  const selfPorts = new Set(results.filter(r => ownAddresses.has(r.host)).map(r => r.port));
  return results
    .filter(r => !(r.host === "127.0.0.1" && selfPorts.has(r.port)))
    .map(r => ownAddresses.has(r.host)
      ? { ...r, hostname: r.hostname ? `${r.hostname} (this machine)` : "this machine" }
      : r
    );
}

export async function scanForPostgres(ports = DEFAULT_PORTS) {
  const portList = Array.isArray(ports) ? ports : [ports];
  const targets = getScanTargets();
  const results = [];

  const loopbackHits = (await withConcurrency(portList, CONCURRENCY, scanLoopback)).filter(Boolean);
  results.push(...loopbackHits);

  for (const { cidr, hosts } of targets) {
    const pairs = hosts.flatMap(host => portList.map(port => ({ host, port })));

    const openPairs = (
      await withConcurrency(pairs, CONCURRENCY, async ({ host, port }) => ({
        host, port,
        open: await probeTcpPort(host, port, PORT_PROBE_TIMEOUT_MS),
      }))
    ).filter(r => r.open);

    const confirmed = await withConcurrency(openPairs, CONCURRENCY, async ({ host, port }) => {
      const [isPostgres, hostname] = await Promise.all([
        verifyPostgres(host, port),
        reverseDns(host),
      ]);
      return isPostgres ? { host, port, hostname } : null;
    });

    for (const server of confirmed) {
      if (server) results.push({ ...server, cidr });
    }
  }

  const servers = dedupeSelfHits(results, getOwnIPv4Addresses());

  return { subnets: targets.map(t => t.cidr), ports: portList, servers };
}
