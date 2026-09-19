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
// log out a staler session belonging to whoever holds the credential.
export const MAX_CONCURRENT_SESSIONS = Number(process.env.SPHURANA_MAX_SESSIONS) || 10;

// Insertion-ordered: the first key is always the least recently logged in,
// which is what gets evicted first.
const sessions = new Map();

/**
 * Records `sessionId` as logged in and returns the session ids that must now
 * be evicted to stay within the cap (usually none). Re-registering an
 * existing session refreshes its position instead of adding another, so a
 * browser that logs in twice doesn't consume two slots.
 */
export function registerSession(sessionId) {
  sessions.delete(sessionId);
  sessions.set(sessionId, Date.now());

  const evicted = [];
  while (sessions.size > MAX_CONCURRENT_SESSIONS) {
    const oldest = sessions.keys().next().value;
    sessions.delete(oldest);
    evicted.push(oldest);
  }
  return evicted;
}

export function unregisterSession(sessionId) {
  sessions.delete(sessionId);
}

export function activeSessionCount() {
  return sessions.size;
}

// Test-only: module-level singleton state, same as connectionStore.js.
export function _resetForTests() {
  sessions.clear();
}
