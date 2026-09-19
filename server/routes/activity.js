import { Router } from "express";
import { getConnection } from "../connectionStore.js";
import { tagInternal, SPHURANA_APPLICATION_NAME } from "../internalQueryTag.js";

export const activityRouter = Router();

const ACTIVITY_QUERY = tagInternal(`
  SELECT
    pid,
    -- Cast to text so pg hands this back as a plain string with its full
    -- microsecond precision intact, rather than auto-converting it to a JS
    -- Date — Date (and JSON.stringify's ISO output) only has millisecond
    -- resolution, which silently truncated real backend_start values (e.g.
    -- .240671 -> .240) and made the pid-reuse check below never match.
    backend_start::text AS backend_start,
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
    -- Excludes ALL of Sphurana's own pooled connections, not just the one
    -- currently running this query — a pool can have several idle members
    -- at once, each its own backend pid, none of which "pid <>
    -- pg_backend_pid()" above catches. Without this, Sphurana's own
    -- infrastructure connections look like ordinary idle client sessions and
    -- can be selected for termination like any other — which used to crash
    -- the whole backend process (see pgErrorGuard.js).
    AND application_name <> '${SPHURANA_APPLICATION_NAME}'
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
      // Postgres's own session-instance identifier — a pid gets reused, but
      // no two backends ever share the same (pid, backend_start) pair. Sent
      // to the client so the kill-confirmation can be tied to *this specific
      // session*, not just whatever process happens to be at this pid by
      // the time a confirming second click lands.
      backendStart: r.backend_start,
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
  const { backendStart } = req.body || {};
  // backendStart is now required, not just an optional safety net. Without
  // it, a client (a crafted request, not necessarily the real UI — the UI
  // itself always sends it) could terminate ANY pid on the server blind,
  // with no evidence it ever actually observed that specific session via
  // GET / first. Requiring it doesn't scope *which* sessions can be killed
  // (this is an ops console — killing sessions other than your own is the
  // point), but it does mean a terminate can only ever target a session this
  // client can prove it actually saw, closing off blind/scripted mass-kill
  // requests that never looked at the activity list at all.
  if (typeof backendStart !== "string" || backendStart.length === 0) {
    return res.status(400).json({ error: "backendStart is required — fetch the session from GET /api/activity first, then terminate that specific session." });
  }
  try {
    // Postgres reuses pids. The UI's kill button requires a confirming
    // second click, and the sessions table auto-refreshes every 2s — plenty
    // of time for the session at this pid to have ended and an unrelated
    // new one to have taken the same pid before that second click lands.
    // Only terminate if backendStart still matches what's actually running
    // under this pid — otherwise this would silently kill the wrong session.
    // Also excludes Sphurana's own connections (application_name), same as
    // the activity listing itself — even a crafted request supplying a real
    // pid+backendStart for one of Sphurana's own pooled backends is refused,
    // not just hidden from the UI.
    const { rows } = await req.dbConn.pool.query(
      // Compare as the same text form it was handed out in, cast back to
      // timestamptz on the way in — an implicit cast here would work for
      // typical ISO input, but being explicit keeps this independent of
      // whatever format the client happened to send.
      `SELECT pg_terminate_backend(pid) AS ok FROM pg_stat_activity
       WHERE pid = $1 AND backend_start = $2::timestamptz AND application_name <> '${SPHURANA_APPLICATION_NAME}'`,
      [pid, backendStart]
    );
    if (rows.length === 0) {
      return res.status(409).json({ ok: false, error: "That session has already ended (or a different session has since taken the same pid) — nothing was terminated." });
    }
    res.json({ ok: rows[0]?.ok === true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});
