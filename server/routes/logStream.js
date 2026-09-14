import { Router } from "express";
import { getConnection } from "../connectionStore.js";
import { getLogStream, setLogStream, clearLogStream } from "../logStreamStore.js";
import { parseLogChunk, LOG_LINE_PREFIX } from "../logLineParser.js";
import { INTERNAL_QUERY_TAG, tagInternal } from "../internalQueryTag.js";

export const logStreamRouter = Router();

const TARGET_LOG_MIN_DURATION = "0";
const MAX_BUFFERED_LEFTOVER = 1_000_000; // guard against runaway memory if a "line" never terminates

async function alterSystemSet(client, param, value) {
  const { rows } = await client.query(tagInternal("SELECT format('ALTER SYSTEM SET %I = %L', $1::text, $2::text) AS sql"), [param, value]);
  await client.query(tagInternal(rows[0].sql));
}

async function currentFileAndSize(client) {
  const { rows } = await client.query(tagInternal(`
    SELECT pg_current_logfile() AS filename,
           (pg_stat_file(pg_current_logfile())).size AS size
  `));
  // pg returns bigint columns as strings (to avoid precision loss) — must cast
  // before any numeric comparison, or "100294" <= "99110" silently evaluates
  // to true (lexicographic string comparison) once the file crosses a digit boundary.
  return { filename: rows[0].filename, size: Number(rows[0].size) };
}

function requireConnection(req, res, next) {
  const conn = getConnection(req.sessionID, "primary");
  if (!conn) return res.status(409).json({ error: "No active database connection." });
  req.dbConn = conn;
  next();
}

/**
 * Reads whatever has been appended to the log since this stream's last read,
 * parses it, and advances the stored offset. Returns the user-visible entries
 * (Sphurana's own housekeeping queries filtered out).
 */
async function readNewEntries(sessionId, stream) {
  const { filename, size } = await currentFileAndSize(stream.client);

  let filenameToUse = stream.filename;
  let offset = stream.offset;
  if (filename !== stream.filename) {
    // Log file rotated — start reading the new file from the beginning.
    filenameToUse = filename;
    offset = 0;
  }

  if (size <= offset) {
    stream.lastPollAt = Date.now();
    return [];
  }

  const { rows: [{ data }] } = await stream.client.query(
    tagInternal("SELECT pg_read_binary_file($1, $2, $3, true) AS data"),
    [filenameToUse, offset, size - offset]
  );
  const text = data ? data.toString("utf8") : "";
  const { entries, leftover } = parseLogChunk(text, stream.leftover);

  // Belt-and-suspenders: the tag catches internal queries from any pooled
  // connection (pid varies), the pid check catches this stream's own fixed
  // dedicated connection even on the off chance a query wasn't tagged.
  const visible = entries.filter(e => e.pid !== stream.backendPid && !e.sql.includes(INTERNAL_QUERY_TAG));

  setLogStream(sessionId, {
    ...stream,
    filename: filenameToUse,
    offset: size,
    leftover: leftover.length > MAX_BUFFERED_LEFTOVER ? "" : leftover,
    lastPollAt: Date.now(),
  });

  return visible;
}

export async function stopInternal(sessionId, stream) {
  try {
    if (stream.client) {
      if (stream.original) {
        await alterSystemSet(stream.client, "log_min_duration_statement", stream.original.log_min_duration_statement);
        await alterSystemSet(stream.client, "log_line_prefix", stream.original.log_line_prefix);
        await stream.client.query(tagInternal("SELECT pg_reload_conf()"));
      }
      stream.client.release();
    }
  } finally {
    clearLogStream(sessionId);
  }
}

logStreamRouter.post("/start", requireConnection, async (req, res) => {
  if (getLogStream(req.sessionID)) {
    return res.status(409).json({ error: "Query log streaming is already active for this session." });
  }

  const client = await req.dbConn.pool.connect();
  try {
    const { rows: [{ is_superuser }] } = await client.query(
      tagInternal("SELECT current_setting('is_superuser') = 'on' AS is_superuser")
    );
    if (!is_superuser) {
      client.release();
      return res.status(403).json({ error: "Connect as a superuser to enable query logging." });
    }

    const { rows: [original] } = await client.query(tagInternal(`
      SELECT current_setting('log_min_duration_statement') AS log_min_duration_statement,
             current_setting('log_line_prefix') AS log_line_prefix,
             current_setting('logging_collector') AS logging_collector,
             pg_postmaster_start_time()::text AS postmaster_start
    `));
    const { rows: [{ pid: backendPid }] } = await client.query(tagInternal("SELECT pg_backend_pid() AS pid"));

    await alterSystemSet(client, "log_min_duration_statement", TARGET_LOG_MIN_DURATION);
    await alterSystemSet(client, "log_line_prefix", LOG_LINE_PREFIX);
    const collectorWasOff = original.logging_collector !== "on";
    if (collectorWasOff) await alterSystemSet(client, "logging_collector", "on");
    await client.query(tagInternal("SELECT pg_reload_conf()"));

    const base = {
      client,
      backendPid,
      original: {
        log_min_duration_statement: original.log_min_duration_statement,
        log_line_prefix: original.log_line_prefix,
      },
      leftover: "",
      lastPollAt: Date.now(),
    };

    if (collectorWasOff) {
      setLogStream(req.sessionID, {
        ...base,
        status: "pending_restart",
        postmasterStartAtRequest: original.postmaster_start,
      });
      return res.json({ status: "pending_restart", needsRestart: true });
    }

    const { filename, size } = await currentFileAndSize(client);
    setLogStream(req.sessionID, { ...base, status: "active", filename, offset: size });
    res.json({ status: "active", needsRestart: false });
  } catch (err) {
    client.release();
    res.status(500).json({ error: err.message });
  }
});

logStreamRouter.get("/status", requireConnection, async (req, res) => {
  const stream = getLogStream(req.sessionID);
  if (!stream) return res.json({ status: "idle" });

  if (stream.status === "pending_restart") {
    try {
      const { rows: [{ start: currentStart, collector }] } = await stream.client.query(tagInternal(`
        SELECT pg_postmaster_start_time()::text AS start, current_setting('logging_collector') AS collector
      `));
      if (currentStart !== stream.postmasterStartAtRequest && collector === "on") {
        const { filename, size } = await currentFileAndSize(stream.client);
        setLogStream(req.sessionID, { ...stream, status: "active", filename, offset: size });
        return res.json({ status: "active", needsRestart: false });
      }
    } catch (err) {
      return res.status(500).json({ error: err.message });
    }
    return res.json({ status: "pending_restart", needsRestart: true });
  }

  res.json({ status: stream.status, needsRestart: false });
});

logStreamRouter.get("/poll", requireConnection, async (req, res) => {
  const stream = getLogStream(req.sessionID);
  if (!stream || stream.status !== "active") {
    return res.status(409).json({ error: "Query log streaming is not active." });
  }

  try {
    res.json({ entries: await readNewEntries(req.sessionID, stream) });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

logStreamRouter.post("/stop", requireConnection, async (req, res) => {
  const stream = getLogStream(req.sessionID);
  if (!stream) return res.json({ ok: true, entries: [] });

  // Final flush before tearing down: anything logged between the last poll and
  // this click would otherwise be lost, even though it's sitting in the file.
  let entries = [];
  if (stream.status === "active") {
    entries = await readNewEntries(req.sessionID, stream).catch(() => []);
  }
  await stopInternal(req.sessionID, stream);
  res.json({ ok: true, entries });
});
