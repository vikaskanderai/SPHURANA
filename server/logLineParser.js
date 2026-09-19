// Matches a fresh log record written with LOG_LINE_PREFIX below. Any line that
// doesn't match is a continuation of the previous record (e.g. a multi-line SQL
// statement) and gets appended to it rather than parsed as a new entry.
export const LOG_LINE_PREFIX = "%m [%p] %u@%d ";

const RECORD_RE = /^(\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}\.\d{3} \S+) \[(\d+)\] (\S+)@(\S+) (LOG|ERROR|WARNING|FATAL|NOTICE|STATEMENT|DETAIL):\s+(.*)$/;
const DURATION_STATEMENT_RE = /^duration:\s+([\d.]+)\s+ms\s+statement:\s([\s\S]*)$/;
const STATEMENT_ONLY_RE = /^statement:\s([\s\S]*)$/;
// Clients using the extended query protocol (most GUI tools, JDBC, psycopg2's
// default mode, etc.) don't produce a plain "statement:" log line at all —
// Postgres logs each query as three separate records: parse, bind, execute.
// "execute" is the one that actually ran with real parameter values bound in,
// so that's what gets shown; parse/bind are protocol bookkeeping for the same
// query and are deliberately ignored to avoid triplicate entries.
const DURATION_EXECUTE_RE = /^duration:\s+([\d.]+)\s+ms\s+execute\s+\S+:\s([\s\S]*)$/;

/**
 * Parses new raw log text into query entries, given text left over (a partial
 * final line) from the previous call. Returns { entries, leftover } — entries
 * only ever contains complete, fully-reconstructed records.
 */
export function parseLogChunk(text, leftover) {
  const combined = leftover + text;
  const lines = combined.split("\n");
  // The last element is either "" (text ended cleanly on a newline) or a
  // partial line yet to be completed by the next chunk — either way, hold it.
  const newLeftover = lines.pop();

  const entries = [];
  let current = null;

  for (const line of lines) {
    const m = line.match(RECORD_RE);
    if (m) {
      const [, timestamp, pid, user, db, level, message] = m;
      // A DETAIL line for the same backend immediately follows the record it
      // belongs to (e.g. "Parameters: $1 = 'foo'" after an extended-protocol
      // execute) — fold its clean message in rather than starting a new
      // record, so bound parameter values show up instead of being dropped.
      if (level === "DETAIL" && current && Number(pid) === current.pid) {
        current.message += "\n" + message;
      } else if (level === "STATEMENT" && current && current.level === "ERROR" && Number(pid) === current.pid) {
        // A failing query never gets the usual "LOG: duration: ... statement:
        // ..." line — Postgres logs it as a separate ERROR record (the
        // message) immediately followed by a STATEMENT record (the actual
        // SQL that failed), same pid. Pair them into one record rather than
        // dropping both, carrying the error text forward so it survives to
        // finalize() below.
        current = { timestamp, pid: Number(pid), user, db, level: "STATEMENT", message, errorMessage: current.message };
      } else {
        if (current) entries.push(finalize(current));
        current = { timestamp, pid: Number(pid), user, db, level, message };
      }
    } else if (current) {
      current.message += "\n" + line;
    }
    // Lines before any record has started (or non-record noise) are dropped.
  }
  if (current) entries.push(finalize(current));

  return { entries: entries.filter(Boolean), leftover: newLeftover };
}

function finalize(record) {
  // The pid a DBA most wants to see is often the one that failed — a query
  // erroring produces no "LOG: duration:" line at all, so this is the only
  // path that ever surfaces it, using the error text captured above.
  if (record.level === "STATEMENT" && record.errorMessage) {
    return {
      timestamp: record.timestamp,
      pid: record.pid,
      user: record.user,
      db: record.db,
      durationMs: null,
      sql: record.message,
      error: record.errorMessage,
    };
  }
  if (record.level !== "LOG") return null;
  const durMatch = record.message.match(DURATION_STATEMENT_RE);
  if (durMatch) {
    return {
      timestamp: record.timestamp,
      pid: record.pid,
      user: record.user,
      db: record.db,
      durationMs: Number(durMatch[1]),
      sql: durMatch[2],
    };
  }
  const stmtMatch = record.message.match(STATEMENT_ONLY_RE);
  if (stmtMatch) {
    return {
      timestamp: record.timestamp,
      pid: record.pid,
      user: record.user,
      db: record.db,
      durationMs: null,
      sql: stmtMatch[1],
    };
  }
  const execMatch = record.message.match(DURATION_EXECUTE_RE);
  if (execMatch) {
    return {
      timestamp: record.timestamp,
      pid: record.pid,
      user: record.user,
      db: record.db,
      durationMs: Number(execMatch[1]),
      sql: execMatch[2],
    };
  }
  return null;
}
