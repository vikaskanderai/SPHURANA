import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import net from "node:net";

const mockInterfaces = vi.fn();
vi.mock("node:os", () => ({
  default: { networkInterfaces: (...args) => mockInterfaces(...args) },
}));

const { getScanTargets, scanForPostgres, dedupeSelfHits, DEFAULT_PORTS } = await import("../server/networkScan.js");

describe("DEFAULT_PORTS", () => {
  it("covers 5432-5435, not just the standard 5432 (multiple local instances)", () => {
    expect(DEFAULT_PORTS).toEqual([5432, 5433, 5434, 5435]);
  });
});

describe("getScanTargets", () => {
  beforeEach(() => mockInterfaces.mockReset());

  it("turns a non-internal /24 IPv4 interface into its usable host range, excluding network/broadcast", () => {
    mockInterfaces.mockReturnValue({
      eth0: [{ family: "IPv4", internal: false, address: "192.168.1.50", netmask: "255.255.255.0" }],
    });
    const targets = getScanTargets();
    expect(targets).toHaveLength(1);
    expect(targets[0].cidr).toBe("192.168.1.0/24");
    expect(targets[0].hosts).toHaveLength(254); // .1 through .254 inclusive
    expect(targets[0].hosts[0]).toBe("192.168.1.1");
    expect(targets[0].hosts.at(-1)).toBe("192.168.1.254");
    expect(targets[0].hosts).not.toContain("192.168.1.0");
    expect(targets[0].hosts).not.toContain("192.168.1.255");
  });

  it("includes the scanning machine's own address in its host range (deliberate — 0.0.0.0-bound Postgres is reachable there)", () => {
    mockInterfaces.mockReturnValue({
      eth0: [{ family: "IPv4", internal: false, address: "192.168.1.50", netmask: "255.255.255.0" }],
    });
    const [target] = getScanTargets();
    expect(target.hosts).toContain("192.168.1.50");
  });

  it("excludes internal (loopback) interfaces", () => {
    mockInterfaces.mockReturnValue({
      lo: [{ family: "IPv4", internal: true, address: "127.0.0.1", netmask: "255.0.0.0" }],
    });
    expect(getScanTargets()).toEqual([]);
  });

  it("excludes IPv6 addresses", () => {
    mockInterfaces.mockReturnValue({
      eth0: [{ family: "IPv6", internal: false, address: "fe80::1", netmask: "ffff:ffff:ffff:ffff::" }],
    });
    expect(getScanTargets()).toEqual([]);
  });

  it("excludes a subnet whose host count exceeds the 1024 safety cap", () => {
    mockInterfaces.mockReturnValue({
      eth0: [{ family: "IPv4", internal: false, address: "10.0.0.5", netmask: "255.0.0.0" }], // /8 => ~16M hosts
    });
    expect(getScanTargets()).toEqual([]);
  });

  it("excludes a /32 (host count 0) without crashing", () => {
    mockInterfaces.mockReturnValue({
      eth0: [{ family: "IPv4", internal: false, address: "10.0.0.5", netmask: "255.255.255.255" }],
    });
    expect(getScanTargets()).toEqual([]);
  });

  it("returns one target per interface when multiple non-internal interfaces exist", () => {
    mockInterfaces.mockReturnValue({
      eth0: [{ family: "IPv4", internal: false, address: "192.168.1.10", netmask: "255.255.255.0" }],
      wlan0: [{ family: "IPv4", internal: false, address: "192.168.50.10", netmask: "255.255.255.0" }],
    });
    const targets = getScanTargets();
    expect(targets.map(t => t.cidr).sort()).toEqual(["192.168.1.0/24", "192.168.50.0/24"]);
  });

  it("returns [] when there are no interfaces at all", () => {
    mockInterfaces.mockReturnValue({});
    expect(getScanTargets()).toEqual([]);
  });
});

// Previously this merge logic was only reachable through the full
// scanForPostgres() pipeline, which needed a real multi-interface network
// (a genuine LAN IP *and* a genuine loopback hit on the same port) to
// exercise the merge branch at all — effectively untestable in CI/sandbox
// environments with a single interface. Extracted into dedupeSelfHits() so
// it can be driven directly with made-up hit lists and IP sets.
describe("dedupeSelfHits", () => {
  it("drops the loopback hit when the same port is also reachable via our own LAN address", () => {
    const results = [
      { host: "127.0.0.1", port: 5432, hostname: "localhost (this machine)", cidr: "loopback" },
      { host: "192.168.1.50", port: 5432, hostname: null, cidr: "192.168.1.0/24" },
    ];
    const own = new Set(["192.168.1.50"]);
    const servers = dedupeSelfHits(results, own);
    expect(servers).toHaveLength(1);
    expect(servers[0].host).toBe("192.168.1.50");
  });

  it("tags the kept LAN hit's hostname with '(this machine)', preserving a real reverse-DNS name if present", () => {
    const results = [
      { host: "127.0.0.1", port: 5432, hostname: "localhost (this machine)", cidr: "loopback" },
      { host: "192.168.1.50", port: 5432, hostname: "devbox.local", cidr: "192.168.1.0/24" },
    ];
    const own = new Set(["192.168.1.50"]);
    const servers = dedupeSelfHits(results, own);
    expect(servers[0].hostname).toBe("devbox.local (this machine)");
  });

  it("falls back to the plain 'this machine' label when the LAN hit has no reverse-DNS hostname", () => {
    const results = [{ host: "192.168.1.50", port: 5432, hostname: null, cidr: "192.168.1.0/24" }];
    const own = new Set(["192.168.1.50"]);
    const servers = dedupeSelfHits(results, own);
    expect(servers[0].hostname).toBe("this machine");
  });

  it("keeps the loopback hit untouched when there's no LAN hit on the same port (Postgres bound to localhost only)", () => {
    const results = [{ host: "127.0.0.1", port: 5432, hostname: "localhost (this machine)", cidr: "loopback" }];
    const own = new Set(["192.168.1.50"]);
    const servers = dedupeSelfHits(results, own);
    expect(servers).toEqual(results);
  });

  it("does not drop a loopback hit on a DIFFERENT port than the LAN hit — each port is its own server", () => {
    const results = [
      { host: "127.0.0.1", port: 5433, hostname: "localhost (this machine)", cidr: "loopback" },
      { host: "192.168.1.50", port: 5432, hostname: null, cidr: "192.168.1.0/24" },
    ];
    const own = new Set(["192.168.1.50"]);
    const servers = dedupeSelfHits(results, own);
    expect(servers).toHaveLength(2);
    expect(servers.find(s => s.host === "127.0.0.1")).toBeDefined();
  });

  it("leaves a hit on a genuinely remote (non-own) LAN address completely unchanged", () => {
    const results = [{ host: "192.168.1.99", port: 5432, hostname: "otherhost", cidr: "192.168.1.0/24" }];
    const own = new Set(["192.168.1.50"]);
    const servers = dedupeSelfHits(results, own);
    expect(servers).toEqual(results);
  });

  it("handles an empty results list without error", () => {
    expect(dedupeSelfHits([], new Set())).toEqual([]);
  });

  it("merges correctly across multiple own addresses (e.g. both an eth0 and a wlan0 IP hit the same port)", () => {
    const results = [
      { host: "127.0.0.1", port: 5432, hostname: "localhost (this machine)", cidr: "loopback" },
      { host: "192.168.1.50", port: 5432, hostname: null, cidr: "192.168.1.0/24" },
      { host: "10.0.0.50", port: 5432, hostname: null, cidr: "10.0.0.0/24" },
    ];
    const own = new Set(["192.168.1.50", "10.0.0.50"]);
    const servers = dedupeSelfHits(results, own);
    expect(servers).toHaveLength(2);
    expect(servers.find(s => s.host === "127.0.0.1")).toBeUndefined();
    expect(servers.map(s => s.hostname)).toEqual(["this machine", "this machine"]);
  });
});

describe("scanForPostgres — loopback stage", () => {
  beforeEach(() => {
    // No LAN interfaces in play for these cases — isolates behavior to the
    // explicit 127.0.0.1 loopback check so no traffic leaves the machine.
    mockInterfaces.mockReturnValue({});
  });

  it("detects the sandbox's own local Postgres on 127.0.0.1:5432 as a confirmed hit (real, non-mocked pg wire-protocol verification)", async () => {
    const result = await scanForPostgres([5432]);
    expect(result.servers).toContainEqual(
      expect.objectContaining({ host: "127.0.0.1", port: 5432, hostname: "localhost (this machine)" })
    );
  }, 10000);

  it("does not report a plain TCP listener that isn't Postgres as a hit (open port != confirmed Postgres)", async () => {
    const server = net.createServer(socket => {
      // Accept the connection but never speak the Postgres wire protocol —
      // simulates "some other service happens to be on this port".
      socket.on("data", () => {});
    });
    await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
    const port = server.address().port;
    try {
      const result = await scanForPostgres([port]);
      expect(result.servers.find(s => s.port === port)).toBeUndefined();
    } finally {
      await new Promise(resolve => server.close(resolve));
    }
  }, 10000);

  it("does not report a closed port as a hit and resolves promptly (no hang) via ECONNREFUSED", async () => {
    const probe = net.createServer();
    await new Promise(resolve => probe.listen(0, "127.0.0.1", resolve));
    const freePort = probe.address().port;
    await new Promise(resolve => probe.close(resolve));

    const start = Date.now();
    const result = await scanForPostgres([freePort]);
    expect(result.servers.find(s => s.port === freePort)).toBeUndefined();
    expect(Date.now() - start).toBeLessThan(2000);
  }, 10000);

  it("echoes back the requested port list and an empty subnets list when no LAN interfaces are present", async () => {
    const result = await scanForPostgres([5432]);
    expect(result.ports).toEqual([5432]);
    expect(result.subnets).toEqual([]);
  }, 10000);
});
