import { Router } from "express";
import pkg from "pg";
import { getConnection, getConnections, setConnection, closeConnection } from "../connectionStore.js";
import { sslOptionFor } from "../pgSsl.js";
import { getLogStream } from "../logStreamStore.js";
import { stopInternal } from "./logStream.js";
import { tagInternal } from "../internalQueryTag.js";

const { Client, Pool } = pkg;

export const dbRouter = Router();

// The log stream holds a client checked out from the "primary" pool for its
// whole lifetime — closing that pool without releasing it first would hang.
async function stopLogStreamIfUsingConnection(sessionId, name) {
  if (name !== "primary") return;
  const stream = getLogStream(sessionId);
  if (stream) await stopInternal(sessionId, stream).catch(() => {});
}

// Script Generator's per-database connections (schemaConnections.js) are only
// ever valid alongside the primary connection they were derived from (same
// credentials, same server) — if primary changes, they could even end up
// pointing at a same-named database on a completely different server.
async function closeSchemaConnectionsIfPrimary(sessionId, name) {
  if (name !== "primary") return;
  const conns = getConnections(sessionId);
  await Promise.all(
    Object.keys(conns).filter(n => n.startsWith("schema:")).map(n => closeConnection(sessionId, n))
  );
}

function poolConfig(body) {
  const { host, port, database, user, password, ssl } = body || {};
  return {
    host,
    port: Number(port) || 5432,
    database,
    user,
    password,
    ssl: sslOptionFor(ssl),
    connectionTimeoutMillis: 5000,
  };
}

dbRouter.post("/test", async (req, res) => {
  const client = new Client(poolConfig(req.body));
  try {
    await client.connect();
    await client.query(tagInternal("SELECT 1"));
    res.json({ ok: true });
  } catch (err) {
    res.status(400).json({ ok: false, error: err.message });
  } finally {
    await client.end().catch(() => {});
  }
});

dbRouter.post("/connect", async (req, res) => {
  const name = req.body?.name || "primary";
  const config = poolConfig(req.body);
  const pool = new Pool({ ...config, max: 5 });
  try {
    await pool.query(tagInternal("SELECT 1"));
  } catch (err) {
    await pool.end().catch(() => {});
    return res.status(400).json({ ok: false, error: err.message });
  }
  await stopLogStreamIfUsingConnection(req.sessionID, name);
  await closeSchemaConnectionsIfPrimary(req.sessionID, name);
  await closeConnection(req.sessionID, name);
  setConnection(req.sessionID, name, {
    pool,
    meta: { name, host: config.host, port: config.port, database: config.database, user: config.user },
  });
  res.json({ ok: true, meta: { name, host: config.host, port: config.port, database: config.database, user: config.user } });
});

dbRouter.post("/disconnect", async (req, res) => {
  const name = req.body?.name || "primary";
  await stopLogStreamIfUsingConnection(req.sessionID, name);
  await closeSchemaConnectionsIfPrimary(req.sessionID, name);
  await closeConnection(req.sessionID, name);
  res.json({ ok: true });
});

dbRouter.get("/status", (req, res) => {
  const conns = getConnections(req.sessionID);
  const status = {};
  for (const [name, conn] of Object.entries(conns)) status[name] = conn.meta;
  res.json(status);
});

dbRouter.get("/databases", async (req, res) => {
  const conn = getConnection(req.sessionID, "primary");
  if (!conn) return res.status(409).json({ error: "No active database connection." });
  try {
    const { rows } = await conn.pool.query(
      tagInternal("SELECT datname FROM pg_database WHERE datistemplate = false ORDER BY datname")
    );
    res.json({ databases: rows.map(r => r.datname) });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});
