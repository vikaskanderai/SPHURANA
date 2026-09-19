import { describe, it, expect, beforeEach } from "vitest";
import {
  registerSession,
  unregisterSession,
  activeSessionCount,
  MAX_CONCURRENT_SESSIONS,
  _resetForTests,
} from "../server/activeSessions.js";

// Regression coverage for a real, reproduced bug: one shared credential could
// create unlimited concurrent sessions — 120 logins produced 120 live
// sessions, all accepted. That's both the multiplier behind connection
// exhaustion (each session can hold its own pools) and unbounded growth in
// express-session's MemoryStore.
describe("activeSessions", () => {
  beforeEach(() => _resetForTests());

  it("evicts nothing while under the cap", () => {
    for (let i = 0; i < MAX_CONCURRENT_SESSIONS; i++) {
      expect(registerSession(`s${i}`)).toEqual([]);
    }
    expect(activeSessionCount()).toBe(MAX_CONCURRENT_SESSIONS);
  });

  it("evicts the OLDEST session once the cap is exceeded, rather than refusing the newest", () => {
    for (let i = 0; i < MAX_CONCURRENT_SESSIONS; i++) registerSession(`s${i}`);
    const evicted = registerSession("newcomer");
    expect(evicted).toEqual(["s0"]);
    expect(activeSessionCount()).toBe(MAX_CONCURRENT_SESSIONS);
  });

  it("holds the count flat no matter how many logins arrive (120 logins -> the cap, not 120)", () => {
    const evictedIds = [];
    for (let i = 0; i < 120; i++) evictedIds.push(...registerSession(`s${i}`));
    expect(activeSessionCount()).toBe(MAX_CONCURRENT_SESSIONS);
    expect(evictedIds).toHaveLength(120 - MAX_CONCURRENT_SESSIONS);
    // Every eviction was of an older session than the one that caused it.
    expect(evictedIds[0]).toBe("s0");
  });

  it("re-registering the same session refreshes it instead of consuming a second slot", () => {
    for (let i = 0; i < MAX_CONCURRENT_SESSIONS; i++) registerSession(`s${i}`);
    expect(registerSession("s0")).toEqual([]); // already known — no eviction
    expect(activeSessionCount()).toBe(MAX_CONCURRENT_SESSIONS);

    // s0 is now the NEWEST, so the next newcomer evicts s1 instead.
    expect(registerSession("newcomer")).toEqual(["s1"]);
  });

  it("unregistering frees a slot so the next login evicts nobody", () => {
    for (let i = 0; i < MAX_CONCURRENT_SESSIONS; i++) registerSession(`s${i}`);
    unregisterSession("s3");
    expect(activeSessionCount()).toBe(MAX_CONCURRENT_SESSIONS - 1);
    expect(registerSession("newcomer")).toEqual([]);
  });

  it("unregistering an unknown session is a harmless no-op", () => {
    registerSession("s0");
    expect(() => unregisterSession("never-seen")).not.toThrow();
    expect(activeSessionCount()).toBe(1);
  });
});
