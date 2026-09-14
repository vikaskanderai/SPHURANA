import { Router } from "express";
import { scanForPostgres, DEFAULT_PORTS } from "../networkScan.js";

export const networkScanRouter = Router();

function isValidPort(port) {
  return Number.isInteger(port) && port >= 1 && port <= 65535;
}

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

  try {
    const result = await scanForPostgres(ports);
    res.json(result);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});
