// Tracks which sessions currently have the Query Log stream active against a
// given target Postgres *server*. log_min_duration_statement / log_line_
// prefix / logging_collector are instance-wide GUCs, not per-connection or
// per-database — two Sphurana sessions connected to the same server (even
// as different users, or browsing different databases on it) share exactly
// one real ON/OFF switch.
//
// Without this, whichever session's stopInternal() runs first restores ITS
// OWN captured "original" settings, even while another session is still
// actively relying on the currently-active (Sphurana) settings — silently
// breaking that other session's stream. The fix: only the session that
// actually turns the switch on (the first one to claim a given target)
// records the real baseline, and the switch is only ever turned back off
// once every session using that target has released it.
const targets = new Map();

/**
 * Keyed by the target cluster's own `system_identifier` (from
 * `pg_control_system()`) rather than the host:port string a user happened
 * to type in — a stable, per-cluster value fixed at initdb time, so two
 * sessions reaching the same physical server via a hostname vs. its IP (or
 * any other spelling difference) still correctly land on the same target.
 * `system_identifier` is a bigint; Postgres/pg hand it back as a string to
 * avoid precision loss on a value that large, and it's kept as that string
 * here too — used only for equality as a Map key, never parsed to Number.
 */
export function targetKeyFor(systemIdentifier) {
  return String(systemIdentifier);
}

/**
 * Registers `sessionId` as a user of `targetKey`. Returns `{ isFirst,
 * original }`. `isFirst` is true only for the session that actually creates
 * the shared entry — that session's `original` becomes the one every later
 * session (and the eventual restore) defers to; `original` in the returned
 * value is always the entry's real baseline, not necessarily the caller's.
 */
export function claimTarget(targetKey, sessionId, original) {
  let entry = targets.get(targetKey);
  if (!entry) {
    entry = { sessionIds: new Set(), original };
    targets.set(targetKey, entry);
    entry.sessionIds.add(sessionId);
    return { isFirst: true, original: entry.original };
  }
  entry.sessionIds.add(sessionId);
  return { isFirst: false, original: entry.original };
}

/**
 * Unregisters `sessionId` from `targetKey`. Returns `{ isLast, original }`.
 * `isLast` is true only when this was the last session using this target —
 * the caller should restore `original` in that case. If other sessions are
 * still registered, `isLast` is false and `original` is null: the caller
 * must NOT touch the shared server settings, since someone else still needs
 * them. Releasing a sessionId that was never claimed (or a target nothing
 * is tracking) is a safe no-op reported as `isLast: true` with no baseline
 * to restore, rather than throwing.
 */
export function releaseTarget(targetKey, sessionId) {
  const entry = targets.get(targetKey);
  if (!entry) return { isLast: true, original: null };
  entry.sessionIds.delete(sessionId);
  if (entry.sessionIds.size === 0) {
    targets.delete(targetKey);
    return { isLast: true, original: entry.original };
  }
  return { isLast: false, original: null };
}

// How many sessions currently share a given target's stream — for status/
// diagnostics use.
export function activeSessionCount(targetKey) {
  return targets.get(targetKey)?.sessionIds.size ?? 0;
}

// Test-only: this module is a singleton (deliberately, like connectionStore.js
// and logStreamStore.js), so tests need a way to reset it between cases.
export function _resetForTests() {
  targets.clear();
}
