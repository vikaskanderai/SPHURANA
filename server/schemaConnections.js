import pkg from "pg";
import { getConnection, setConnection } from "./connectionStore.js";
import { tagInternal } from "./internalQueryTag.js";

const { Pool } = pkg;

/**
 * Returns a live pool connected to `dbName` on the same server as the
 * session's primary connection, opening and caching a new one if needed.
 * Postgres has no cross-database queries — browsing a different database's
 * schema genuinely requires its own connection, not just a client-side filter
 * (unlike Activity Monitor, where pg_stat_activity is already instance-wide).
 */
export async function getPoolForDatabase(sessionId, dbName) {
  const primary = getConnection(sessionId, "primary");
  if (!primary) throw new Error("No active database connection.");
  if (dbName === primary.meta.database) return primary.pool;

  const cacheName = `schema:${dbName}`;
  const cached = getConnection(sessionId, cacheName);
  if (cached) return cached.pool;

  const { host, port, user, password, ssl } = primary.pool.options;
  const pool = new Pool({ host, port, user, password, ssl, database: dbName, max: 3 });
  await pool.query(tagInternal("SELECT 1")); // fail fast if this role can't access dbName
  setConnection(sessionId, cacheName, { pool, meta: { name: cacheName, host, port, database: dbName, user } });
  return pool;
}
