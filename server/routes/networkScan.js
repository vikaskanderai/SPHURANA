import { Router } from "express";
import { scanForPostgres, DEFAULT_PORTS } from "../networkScan.js";

export const networkScanRouter = Router();

function isValidPort(port) {
  return Number.isInteger(port) && port >= 1 && port <= 65535;
}

// A scan sweeps every host on every local subnet across all requested ports
// — real sockets against real LAN hosts, not a cheap operation. With no
// throttle, concurrent /api/network/scan requests (several tabs, a slow
// first scan someone retries, or just scripted abuse) each launch their own
// full sweep at once, multiplying that traffic against every machine on the
// LAN. This makes concurrent scans single-flight: an identical scan already
// running is shared (the caller gets the same result once it finishes,
// rather than starting a redundant one), and a scan with different ports is
// refused outright until the first one completes, rather than running
// alongside it.
let inFlight = null; // { ports: number[], promise: Promise<object> } | null

const sortedKey = (ports) => JSON.stringify([...ports].sort((a, b) => a - b));

networkScanRouter.post("/", async (req, res) => {
  let ports = DEFAULT_PORTS;
  if (req.body?.ports !== undefined) {
    if (!Array.isArray(req.body.ports)) {
      return res.status(400).json({ error: "ports must be an array." });
    }
    ports = req.body.ports.map(Number);
  } else if (req.body?.port !== undefined) {
    ports = [Number(req.body.port)];
  }

  if (ports.length === 0 || !ports.every(isValidPort)) {
    return res.status(400).json({ error: "Invalid port(s)." });
  }

  if (inFlight) {
    if (sortedKey(inFlight.ports) === sortedKey(ports)) {
      // Identical scan already running — share its result instead of
      // launching a redundant second sweep of the same subnets/ports.
      try {
        return res.json(await inFlight.promise);
      } catch (err) {
        return res.status(500).json({ error: err.message });
      }
    }
    return res.status(429).json({ error: "A network scan is already in progress. Try again once it finishes." });
  }

  const promise = scanForPostgres(ports);
  inFlight = { ports, promise };
  try {
    res.json(await promise);
  } catch (err) {
    res.status(500).json({ error: err.message });
  } finally {
    inFlight = null;
  }
});
