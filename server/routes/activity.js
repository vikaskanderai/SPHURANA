import { Router } from "express";
import { getConnection } from "../connectionStore.js";
import { tagInternal } from "../internalQueryTag.js";

export const activityRouter = Router();

const ACTIVITY_QUERY = tagInternal(`
  SELECT
    pid,
    usename AS "user",
    datname AS db,
    CASE
      WHEN state = 'idle in transaction' THEN 'idletx'
      WHEN wait_event_type = 'Lock' THEN 'waiting'
      WHEN state = 'active' THEN 'active'
      ELSE 'idle'
    END AS state,
    CASE
      WHEN wait_event_type IS NULL OR wait_event_type = 'Client' THEN NULL
      ELSE wait_event_type || ':' || wait_event
    END AS wait,
    query,
    CASE
      WHEN state = 'idle' THEN NULL
      WHEN state = 'idle in transaction' THEN round(extract(epoch FROM now() - xact_start)::numeric, 1)
      ELSE round(extract(epoch FROM now() - query_start)::numeric, 1)
    END AS dur_seconds
  FROM pg_stat_activity
  WHERE pid <> pg_backend_pid() AND backend_type = 'client backend'
  ORDER BY query_start NULLS LAST;
`);

function requireConnection(req, res, next) {
  const conn = getConnection(req.sessionID, "primary");
  if (!conn) return res.status(409).json({ error: "No active database connection." });
  req.dbConn = conn;
  next();
}

activityRouter.get("/", requireConnection, async (req, res) => {
  try {
    const { rows } = await req.dbConn.pool.query(ACTIVITY_QUERY);
    res.json(rows.map(r => ({
      pid: r.pid,
      user: r.user ?? "",
      db: r.db ?? "",
      state: r.state,
      wait: r.wait ?? "—",
      query: r.query ?? "",
      dur: r.dur_seconds == null ? "—" : `${r.dur_seconds}s`,
    })));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

activityRouter.post("/:pid/terminate", requireConnection, async (req, res) => {
  const pid = Number(req.params.pid);
  if (!Number.isInteger(pid)) return res.status(400).json({ error: "Invalid pid." });
  try {
    const { rows } = await req.dbConn.pool.query("SELECT pg_terminate_backend($1) AS ok", [pid]);
    res.json({ ok: rows[0]?.ok === true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});
