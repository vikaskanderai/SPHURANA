import { boundedInt } from "./envNumbers.js";

// Tracks which sessions are currently logged in, and caps how many there can
// be at once.
//
// There is one shared credential, and nothing previously limited how many
// sessions it could create: 120 logins produced 120 live sessions, all
// accepted. That matters twice over. It's the multiplier behind connection
// exhaustion (every session can hold its own pools), and express-session's
// MemoryStore — which this app uses, and which is explicitly documented as
// leaking rather than being production-grade — grows without bound alongside
// it. Capping concurrent sessions bounds both, and is what makes MemoryStore
// defensible here: its documented failure mode is unbounded growth, and this
// removes the "unbounded" part. (A real store would still be the right call
// if Sphurana ever ran multi-process, since MemoryStore is per-process.)
//
// The cap EVICTS the oldest session rather than refusing the newest. Refusing
// would lock the real operator out of a fresh browser until old sessions
// aged out on their own — the same "a throttle that denies the only account"
// shape that server/loginLockout.js exists to avoid. Evicting can only ever
// log out a staler session belonging to the same account.
//
// "the same account" is the important part, and it's why the cap is PER
// ROLE rather than one shared pool. When there was a single credential, a
// shared pool was harmless: evicting always logged out the same person. With
// a developer and an application engineer they're two different people, and
// a shared pool means the developer opening enough tabs silently signs the
// application engineer out mid-task (and vice versa) — one person's browsing
// habits terminating another's session, for no reason either could see.
// Separate pools mean each account's limit is its own business. The total is
// still bounded (roles x cap), and the global backend cap in
// connectionStore.js is what actually protects Postgres either way.
// Validated rather than `Number(...) || 10`: that read silently ignored an
// explicit 0, took a fraction literally, and let a negative value through to
// the eviction loop below, where it crashed the first login for that role.
// See server/envNumbers.js. The lower bound is 1 because a cap of 0 would
// mean every login instantly evicts itself — not a configuration anyone
// wants, so it's reported rather than honoured.
export const MAX_CONCURRENT_SESSIONS = boundedInt(process.env.SPHURANA_MAX_SESSIONS, {
  name: "SPHURANA_MAX_SESSIONS",
  min: 1,
  max: 1000,
  fallback: 10,
}).value;

// sessionId -> { role, at }. Insertion-ordered, so the first entry matching a
// given role is always that role's least recently logged in.
const sessions = new Map();

/**
 * Records `sessionId` as logged in under `role`, and returns the session ids
 * that must now be evicted to stay within that role's cap (usually none).
 * Re-registering an existing session refreshes its position instead of
 * adding another, so a browser that logs in twice doesn't consume two slots.
 */
export function registerSession(sessionId, role) {
  sessions.delete(sessionId);
  sessions.set(sessionId, { role, at: Date.now() });

  const evicted = [];
  // Only this role's own sessions are candidates — never the other account's.
  let sameRole = [...sessions].filter(([, v]) => v.role === role);
  // `sameRole.length > 0` is unreachable given the validated cap above, and
  // is kept anyway: without it a non-positive cap kept this condition true
  // past an empty array, and `const [oldest] = undefined` threw a TypeError
  // out of the /login handler. Structurally guaranteeing the loop can't run
  // off the end is worth more than the one redundant comparison.
  while (sameRole.length > MAX_CONCURRENT_SESSIONS && sameRole.length > 0) {
    const [oldest] = sameRole.shift();
    sessions.delete(oldest);
    evicted.push(oldest);
  }
  return evicted;
}

export function unregisterSession(sessionId) {
  sessions.delete(sessionId);
}

/** Live sessions, or just those for `role` when one is given. */
export function activeSessionCount(role) {
  if (role === undefined) return sessions.size;
  let n = 0;
  for (const v of sessions.values()) if (v.role === role) n++;
  return n;
}

// Test-only: module-level singleton state, same as connectionStore.js.
export function _resetForTests() {
  sessions.clear();
}
