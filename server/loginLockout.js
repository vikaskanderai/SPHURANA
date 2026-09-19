// In-memory brute-force protection for /api/auth/login. Deliberately simple
// (no new dependency) to match the rest of this codebase's small,
// purpose-built modules — tracked per client IP since there's only ever one
// real account (SPHURANA_USER), so per-username tracking wouldn't add anything.
//
// There is exactly one account, so ANY throttle that *refuses* an attempt
// also refuses the real operator: a third party who never needs to guess the
// password correctly can make valid credentials come back as an error, just
// by failing a few times from the same apparent IP. Two earlier designs both
// had that property — first a fixed 5-minute hard lockout, then a shorter
// exponential one — differing only in how long the operator was shut out.
//
// So this does not refuse. It QUEUES. Each attempt reserves the next
// evaluation slot for its IP and waits for it, and is then actually
// evaluated — which means a correct password always succeeds, it just may
// arrive late. Rate limiting survives because slots are serialized per IP:
// firing a thousand guesses concurrently buys an attacker nothing, since
// they're evaluated one slot apart, not all at once. The only request still
// turned away outright is one arriving when that IP's queue is already
// deeper than MAX_QUEUE_WAIT_MS — genuine flooding, and it self-clears as
// the queue drains rather than being renewed by each new failure.
const FREE_ATTEMPTS = 3; // first few failures (typos) are evaluated with no wait at all
const BASE_DELAY_MS = 1000;
const MAX_DELAY_MS = 30 * 1000;
// Ceiling on how long a single attempt will sit queued before being
// evaluated. Also bounds how many attempts from one IP can be waiting at
// once (queue depth x spacing can't exceed it), so a flood can't pile up
// unbounded pending timers.
const MAX_QUEUE_WAIT_MS = 30 * 1000;
// A failure streak older than this doesn't count toward the spacing — keeps
// the Map from accumulating entries forever and means a legitimate user who
// mistyped their password once isn't still being spaced out an hour later.
const WINDOW_MS = 5 * 60 * 1000;

const attempts = new Map();

// Spacing enforced between consecutive evaluations from one IP, given how
// many failures it has accumulated.
function delayForCount(count) {
  if (count <= FREE_ATTEMPTS) return 0;
  const exp = count - FREE_ATTEMPTS - 1;
  return Math.min(MAX_DELAY_MS, BASE_DELAY_MS * 2 ** exp);
}

// An IP that fails once and never comes back would otherwise sit in the Map
// forever — the window-reset check in recordFailure only runs on that same
// IP's *next* attempt, which never happens. On a long-lived process (or one
// getting hit by many transient/spoofed IPs) that's an unbounded leak. Sweep
// out anything whose failure window has lapsed and whose queue has drained,
// on a timer independent of whether the IP ever attempts again.
const SWEEP_INTERVAL_MS = 5 * 60 * 1000;

function sweepExpired() {
  const now = Date.now();
  for (const [key, entry] of attempts) {
    const windowExpired = now - entry.firstAttemptAt > WINDOW_MS;
    const queueDrained = entry.nextSlotAt <= now;
    if (windowExpired && queueDrained) attempts.delete(key);
  }
}

// unref() so this timer alone never keeps the process (or a test run) alive.
const sweepTimer = setInterval(sweepExpired, SWEEP_INTERVAL_MS);
sweepTimer.unref();

function keyFor(req) {
  return req.ip;
}

function entryFor(key, now) {
  let entry = attempts.get(key);
  if (!entry || now - entry.firstAttemptAt > WINDOW_MS) {
    entry = { count: 0, firstAttemptAt: now, lastFailureAt: 0, nextSlotAt: 0 };
    attempts.set(key, entry);
  }
  return entry;
}

/**
 * Claims this IP's next evaluation slot. Returns `{ accepted: true, waitMs }`
 * — the caller must wait `waitMs`, then evaluate the credentials for real —
 * or `{ accepted: false, retryAfterMs }` when that IP's queue is already
 * deeper than MAX_QUEUE_WAIT_MS.
 *
 * The slot is reserved (not just measured) so that concurrent attempts each
 * get their own later slot instead of all reading the same "it's clear now"
 * and evaluating together — that reservation is what makes concurrency
 * useless to an attacker. It's computed from count + 1 because the spacing
 * this attempt imposes on the next one is the spacing that applies once
 * this attempt has failed; if it succeeds instead, recordSuccess() drops the
 * whole entry and no spacing survives.
 */
export function reserveAttemptSlot(req) {
  const now = Date.now();
  const entry = entryFor(keyFor(req), now);
  const slotAt = Math.max(now, entry.nextSlotAt);
  const waitMs = slotAt - now;
  if (waitMs > MAX_QUEUE_WAIT_MS) return { accepted: false, retryAfterMs: waitMs };
  entry.nextSlotAt = slotAt + delayForCount(entry.count + 1);
  return { accepted: true, waitMs };
}

export function recordFailure(req) {
  const now = Date.now();
  const entry = entryFor(keyFor(req), now);
  entry.count++;
  entry.lastFailureAt = now;
}

export function recordSuccess(req) {
  attempts.delete(keyFor(req));
}

// Test-only: this module's state is a module-level singleton (deliberately —
// it needs to persist across requests), which means tests sharing the same
// client IP (as they all do under supertest) would otherwise bleed throttle
// state into each other.
export function _resetForTests() {
  attempts.clear();
}

// Test-only: runs the sweep synchronously instead of waiting on the real
// interval, so the self-cleaning behavior can be asserted deterministically.
export function _sweepForTests() {
  sweepExpired();
}

// Test-only: exposes whether a key currently has an entry at all, since the
// public functions can't distinguish "no entry" from "an entry whose queue
// happens to be clear right now" from the outside.
export function _hasEntryForTests(key) {
  return attempts.has(key);
}
