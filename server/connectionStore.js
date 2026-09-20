import { boundedInt } from "./envNumbers.js";

// Live pg.Pool objects can't be stored in the session store (they're not serializable),
// so they live here in memory, keyed by session id, and are torn down on disconnect/logout.
const store = new Map();

// A single session can otherwise open an unbounded number of named
// connections — db.js's /connect lets the client name each one arbitrarily,
// and schemaConnections.js opens one more per distinct database Schema
// Diff/Script Generator browses — each a real pg.Pool holding up to `max`
// live backends. Reproduced directly: one session opening ~40 named
// connections pushed the server well past a realistic Postgres
// max_connections before anything else in this app would have stopped it.
// This caps how many an individual session can hold open at once; it says
// nothing about how many sessions there are, which is a separate concern.
export const MAX_CONNECTIONS_PER_SESSION = 10;

// The per-session cap above bounds one session; it does nothing to bound the
// server. Login is a single shared credential with no inherent limit on how
// many sessions exist at once, so N sessions x 10 pools still exhausts the
// target Postgres: reproduced directly against a server with
// max_connections=50, where 9 concurrent sessions drove it to "FATAL: sorry,
// too many clients already" and locked an unrelated psql out of the database
// entirely. Sphurana staying up while making the database unusable for
// everyone else is not an acceptable failure mode for an ops console.
//
// So this is the bound that actually matters, and it's counted in *backends*
// rather than pools: a pool isn't one connection, it's up to `max` of them,
// and the primary (max 5) and per-database schema pools (max 3) differ. The
// default leaves plenty of headroom under a stock max_connections of 100
// while still allowing several concurrent operators; SPHURANA_MAX_BACKENDS
// tunes it for a server configured lower (or much higher).
// Validated rather than `Number(...) || 40` — same reasoning as
// SPHURANA_MAX_SESSIONS (see server/envNumbers.js). A 0 here would silently
// become 40, and a negative one would refuse every connection with an error
// blaming the cap rather than the setting.
export const MAX_TOTAL_BACKENDS = boundedInt(process.env.SPHURANA_MAX_BACKENDS, {
  name: "SPHURANA_MAX_BACKENDS",
  min: 1,
  max: 10000,
  fallback: 40,
}).value;

export class ConnectionLimitError extends Error {}

// How many real Postgres backends a stored connection can occupy. pg defaults
// a Pool to 10 when `max` isn't set, so an unknown shape is assumed to be
// that rather than a cheap 1 — undercounting here would defeat the cap.
function backendsFor(conn) {
  const max = conn?.pool?.options?.max;
  return Number.isFinite(max) ? max : 10;
}

export function totalBackendsInUse() {
  let total = 0;
  for (const conns of store.values()) {
    for (const conn of Object.values(conns)) total += backendsFor(conn);
  }
  return total;
}

export function getConnections(sessionId) {
  if (!store.has(sessionId)) store.set(sessionId, {});
  return store.get(sessionId);
}

export function getConnection(sessionId, name) {
  return getConnections(sessionId)[name];
}

export function setConnection(sessionId, name, conn) {
  const conns = getConnections(sessionId);
  // Only growth (a genuinely new name) counts against the cap — replacing an
  // existing connection under the same name (e.g. reconnecting "primary")
  // isn't opening one more, so it must never be blocked by this.
  if (!(name in conns) && Object.keys(conns).length >= MAX_CONNECTIONS_PER_SESSION) {
    throw new ConnectionLimitError(
      `This session already has the maximum of ${MAX_CONNECTIONS_PER_SESSION} open connections — disconnect one before opening another.`
    );
  }
  // Replacing a name frees whatever the old connection held, so the check is
  // on the net change, not on the new pool's size alone.
  const replacing = name in conns ? backendsFor(conns[name]) : 0;
  if (totalBackendsInUse() - replacing + backendsFor(conn) > MAX_TOTAL_BACKENDS) {
    throw new ConnectionLimitError(
      `Sphurana is already holding its maximum of ${MAX_TOTAL_BACKENDS} database connections across all sessions — close some, or raise SPHURANA_MAX_BACKENDS.`
    );
  }
  conns[name] = conn;
}

export async function closeConnection(sessionId, name) {
  const conns = getConnections(sessionId);
  const conn = conns[name];
  if (conn) {
    await conn.pool.end().catch(() => {});
    delete conns[name];
  }
}

export async function closeAllConnections(sessionId) {
  const conns = getConnections(sessionId);
  await Promise.all(Object.keys(conns).map(name => closeConnection(sessionId, name)));
  store.delete(sessionId);
}

// For the connection-pool watchdog: every session id we're holding any state
// for (even an empty {} from a status check that never opened a connection),
// so it can be reconciled against which sessions the session store still
// considers valid.
export function getTrackedSessionIds() {
  return [...store.keys()];
}

// Test-only: module-level singleton state, and the global backend cap makes
// it genuinely shared across cases — one test's leftover connections would
// otherwise eat into the next one's budget.
export function _resetForTests() {
  store.clear();
}
