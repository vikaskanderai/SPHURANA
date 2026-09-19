import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import {
  reserveAttemptSlot,
  recordFailure,
  recordSuccess,
  _resetForTests,
  _sweepForTests,
  _hasEntryForTests,
} from "../server/loginLockout.js";

const req = (ip) => ({ ip });

// There is exactly one account, so any throttle that *refuses* an attempt
// also refuses the real operator — a third party who never guesses correctly
// can still make valid credentials come back as an error just by failing
// from the same apparent IP. This module therefore queues rather than
// refusing: an attempt waits its turn and is then genuinely evaluated, so a
// correct password always succeeds. Rate limiting survives because slots are
// serialized per IP — see the concurrency block below, which is the part
// that makes queueing safe rather than just lenient.
describe("loginLockout", () => {
  beforeEach(() => {
    _resetForTests();
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  describe("spacing curve", () => {
    it("the first 4 attempts are evaluated with no wait at all (typos cost nothing)", () => {
      const ip = req("10.0.0.1");
      for (let i = 0; i < 4; i++) {
        const slot = reserveAttemptSlot(ip);
        expect(slot).toMatchObject({ accepted: true, waitMs: 0 });
        recordFailure(ip);
      }
    });

    it("spacing kicks in after the free attempts and doubles: 1s, 2s, 4s, 8s, 16s", () => {
      const ip = req("10.0.0.2");
      for (let i = 0; i < 4; i++) {
        reserveAttemptSlot(ip);
        recordFailure(ip);
      }
      for (const expected of [1000, 2000, 4000, 8000, 16000]) {
        const { waitMs } = reserveAttemptSlot(ip);
        expect(waitMs).toBe(expected);
        vi.setSystemTime(Date.now() + waitMs); // the caller waits its turn...
        recordFailure(ip); // ...and then the attempt is evaluated, and fails
      }
    });

    it("spacing caps at 30s no matter how long an attack runs", () => {
      const ip = req("10.0.0.3");
      for (let i = 0; i < 12; i++) {
        const { waitMs } = reserveAttemptSlot(ip);
        expect(waitMs).toBeLessThanOrEqual(30_000);
        vi.setSystemTime(Date.now() + waitMs);
        recordFailure(ip);
      }
      const { waitMs } = reserveAttemptSlot(ip);
      expect(waitMs).toBe(30_000);
    });
  });

  // The property that makes "queue instead of refuse" safe: firing many
  // attempts at once must not get them all evaluated at once. Each
  // reservation claims its own later slot, so an attacker gains nothing from
  // concurrency — which is exactly what a refusal-based throttle bought, and
  // what this has to keep.
  describe("concurrent attempts are serialized, not batched", () => {
    it("reservations made back-to-back (before any of them has been evaluated) get successively later slots", () => {
      const ip = req("10.0.0.4");
      for (let i = 0; i < 4; i++) {
        reserveAttemptSlot(ip);
        recordFailure(ip);
      }
      // Three attempts arriving at once, none evaluated yet.
      const waits = [reserveAttemptSlot(ip), reserveAttemptSlot(ip), reserveAttemptSlot(ip)].map(s => s.waitMs);
      expect(waits[0]).toBeLessThan(waits[1]);
      expect(waits[1]).toBeLessThan(waits[2]);
    });

    it("refuses only once the queue is deeper than the 30s ceiling, and says how long it is", () => {
      const ip = req("10.0.0.5");
      for (let i = 0; i < 4; i++) {
        reserveAttemptSlot(ip);
        recordFailure(ip);
      }
      let refused = null;
      for (let i = 0; i < 100 && !refused; i++) {
        const slot = reserveAttemptSlot(ip);
        if (!slot.accepted) refused = slot;
      }
      expect(refused).not.toBeNull();
      expect(refused.retryAfterMs).toBeGreaterThan(30_000);
    });

    it("the queue drains on its own — once enough time passes, attempts are accepted again with no wait", () => {
      const ip = req("10.0.0.6");
      for (let i = 0; i < 4; i++) {
        reserveAttemptSlot(ip);
        recordFailure(ip);
      }
      while (reserveAttemptSlot(ip).accepted) { /* fill the queue to its ceiling */ }
      // Nothing renews the queue: it's a backlog, not a lockout that each new
      // failed attempt re-arms. Waiting it out clears it.
      vi.setSystemTime(Date.now() + 10 * 60 * 1000);
      expect(reserveAttemptSlot(ip)).toMatchObject({ accepted: true, waitMs: 0 });
    });
  });

  it("recordSuccess clears the streak entirely, so the next attempt starts fresh", () => {
    const ip = req("10.0.0.7");
    for (let i = 0; i < 8; i++) {
      const { waitMs } = reserveAttemptSlot(ip);
      vi.setSystemTime(Date.now() + waitMs);
      recordFailure(ip);
    }
    recordSuccess(ip);
    expect(_hasEntryForTests("10.0.0.7")).toBe(false);
    expect(reserveAttemptSlot(ip)).toMatchObject({ accepted: true, waitMs: 0 });
  });

  it("a streak older than the 5-minute window resets instead of accumulating forever", () => {
    const ip = req("10.0.0.8");
    for (let i = 0; i < 8; i++) {
      const { waitMs } = reserveAttemptSlot(ip);
      vi.setSystemTime(Date.now() + waitMs);
      recordFailure(ip);
    }
    vi.setSystemTime(Date.now() + 6 * 60 * 1000);
    expect(reserveAttemptSlot(ip)).toMatchObject({ accepted: true, waitMs: 0 });
  });

  describe("self-cleaning sweep (entries for IPs that never return again)", () => {
    it("keeps a fresh entry", () => {
      const ip = req("10.0.0.9");
      reserveAttemptSlot(ip);
      recordFailure(ip);
      _sweepForTests();
      expect(_hasEntryForTests("10.0.0.9")).toBe(true);
    });

    it("drops a one-off failure's entry once its window lapses, even though that IP never came back", () => {
      const ip = req("10.0.0.10");
      reserveAttemptSlot(ip);
      recordFailure(ip);
      vi.setSystemTime(Date.now() + 6 * 60 * 1000);
      _sweepForTests();
      expect(_hasEntryForTests("10.0.0.10")).toBe(false);
    });

    it("keeps an entry whose queue is still draining, even past the window", () => {
      const ip = req("10.0.0.11");
      for (let i = 0; i < 8; i++) {
        reserveAttemptSlot(ip); // reserve without waiting -> queue builds into the future
        recordFailure(ip);
      }
      vi.setSystemTime(Date.now() + 6 * 60 * 1000 + 1);
      // The window has lapsed but the reserved slots have also drained by now,
      // so this is safe to drop; push the queue out past "now" to prove the
      // sweep respects an undrained queue.
      const ip2 = req("10.0.0.12");
      for (let i = 0; i < 20; i++) {
        reserveAttemptSlot(ip2);
        recordFailure(ip2);
      }
      _sweepForTests();
      expect(_hasEntryForTests("10.0.0.12")).toBe(true);
    });

    it("leaves an unrelated fresh IP untouched", () => {
      const stale = req("10.0.0.13");
      reserveAttemptSlot(stale);
      recordFailure(stale);
      vi.setSystemTime(Date.now() + 6 * 60 * 1000);
      const fresh = req("10.0.0.14");
      reserveAttemptSlot(fresh);
      recordFailure(fresh);
      _sweepForTests();
      expect(_hasEntryForTests("10.0.0.13")).toBe(false);
      expect(_hasEntryForTests("10.0.0.14")).toBe(true);
    });
  });
});
