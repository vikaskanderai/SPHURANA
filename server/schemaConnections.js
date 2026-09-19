import pkg from "pg";
import { getConnection, setConnection, ConnectionLimitError } from "./connectionStore.js";
import { tagInternal, SPHURANA_APPLICATION_NAME } from "./internalQueryTag.js";
import { guardPoolErrors } from "./pgErrorGuard.js";
import { assertValidDatabaseName } from "./validateConnectionParams.js";

const { Pool } = pkg;

/**
 * Returns a live pool connected to `dbName` on the same server as the
 * session's primary connection, opening and caching a new one if needed.
 * Postgres has no cross-database queries — browsing a different database's
 * schema genuinely requires its own connection, not just a client-side filter
 * (unlike Activity Monitor, where pg_stat_activity is already instance-wide).
 */
export async function getPoolForDatabase(sessionId, dbName) {
  // Guarded here rather than only at each route because this is the single
  // point where a caller-supplied database name reaches `new Pool` — and a
  // non-string one (Express turns `?db=x&db=y` into an array on its own)
  // doesn't fail the request, it crashes the entire process from inside pg's
  // socket callback, where neither the pool's 'error' handler nor the
  // route's try/catch can reach it. Every current and future caller gets
  // this check by construction.
  assertValidDatabaseName(dbName);

  const primary = getConnection(sessionId, "primary");
  if (!primary) throw new Error("No active database connection.");
  if (dbName === primary.meta.database) return primary.pool;

  const cacheName = `schema:${dbName}`;
  const cached = getConnection(sessionId, cacheName);
  if (cached) return cached.pool;

  const { host, port, user, password, ssl } = primary.pool.options;
  const pool = guardPoolErrors(
    new Pool({ host, port, user, password, ssl, database: dbName, max: 3, application_name: SPHURANA_APPLICATION_NAME }),
    `schema:${dbName}`
  );
  try {
    await pool.query(tagInternal("SELECT 1")); // fail fast if this role can't access dbName
  } catch (err) {
    // Otherwise a role that can't access dbName (or any other validation
    // failure) leaves this pool open with nothing ever using or closing it —
    // an orphaned connection that sits there until the process restarts.
    await pool.end().catch(() => {});
    throw err;
  }
  try {
    setConnection(sessionId, cacheName, { pool, meta: { name: cacheName, host, port, database: dbName, user } });
  } catch (err) {
    if (err instanceof ConnectionLimitError) await pool.end().catch(() => {});
    throw err;
  }
  return pool;
}
