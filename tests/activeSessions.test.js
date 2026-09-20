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
      expect(registerSession(`s${i}`, "developer")).toEqual([]);
    }
    expect(activeSessionCount()).toBe(MAX_CONCURRENT_SESSIONS);
  });

  it("evicts the OLDEST session once the cap is exceeded, rather than refusing the newest", () => {
    for (let i = 0; i < MAX_CONCURRENT_SESSIONS; i++) registerSession(`s${i}`, "developer");
    const evicted = registerSession("newcomer", "developer");
    expect(evicted).toEqual(["s0"]);
    expect(activeSessionCount()).toBe(MAX_CONCURRENT_SESSIONS);
  });

  it("holds the count flat no matter how many logins arrive (120 logins -> the cap, not 120)", () => {
    const evictedIds = [];
    for (let i = 0; i < 120; i++) evictedIds.push(...registerSession(`s${i}`, "developer"));
    expect(activeSessionCount()).toBe(MAX_CONCURRENT_SESSIONS);
    expect(evictedIds).toHaveLength(120 - MAX_CONCURRENT_SESSIONS);
    // Every eviction was of an older session than the one that caused it.
    expect(evictedIds[0]).toBe("s0");
  });

  it("re-registering the same session refreshes it instead of consuming a second slot", () => {
    for (let i = 0; i < MAX_CONCURRENT_SESSIONS; i++) registerSession(`s${i}`, "developer");
    expect(registerSession("s0", "developer")).toEqual([]); // already known — no eviction
    expect(activeSessionCount()).toBe(MAX_CONCURRENT_SESSIONS);

    // s0 is now the NEWEST, so the next newcomer evicts s1 instead.
    expect(registerSession("newcomer", "developer")).toEqual(["s1"]);
  });

  it("unregistering frees a slot so the next login evicts nobody", () => {
    for (let i = 0; i < MAX_CONCURRENT_SESSIONS; i++) registerSession(`s${i}`, "developer");
    unregisterSession("s3");
    expect(activeSessionCount()).toBe(MAX_CONCURRENT_SESSIONS - 1);
    expect(registerSession("newcomer", "developer")).toEqual([]);
  });

  it("unregistering an unknown session is a harmless no-op", () => {
    registerSession("s0", "developer");
    expect(() => unregisterSession("never-seen")).not.toThrow();
    expect(activeSessionCount()).toBe(1);
  });

  // The cap is per role, not one shared pool. A shared pool was harmless
  // under a single credential — evicting always logged out the same person.
  // With two accounts belonging to two different people, it would mean the
  // developer opening enough tabs silently signs the application engineer
  // out mid-task, and vice versa.
  describe("the two accounts have separate slot pools", () => {
    const fill = (role) => {
      for (let i = 0; i < MAX_CONCURRENT_SESSIONS; i++) registerSession(`${role}-${i}`, role);
    };

    it("a developer filling its cap evicts none of the application engineer's sessions", () => {
      fill("appEngineer");
      fill("developer");
      const evicted = registerSession("developer-extra", "developer");
      expect(evicted).toEqual(["developer-0"]);
      expect(activeSessionCount("appEngineer")).toBe(MAX_CONCURRENT_SESSIONS);
    });

    it("and the reverse — an application engineer never evicts the developer", () => {
      fill("developer");
      fill("appEngineer");
      const evicted = registerSession("appEngineer-extra", "appEngineer");
      expect(evicted).toEqual(["appEngineer-0"]);
      expect(activeSessionCount("developer")).toBe(MAX_CONCURRENT_SESSIONS);
    });

    it("one account at its cap doesn't stop the other from signing in at all", () => {
      fill("developer");
      expect(registerSession("appEngineer-first", "appEngineer")).toEqual([]);
    });

    it("each role gets its own full allowance, so the total is roles x cap", () => {
      fill("developer");
      fill("appEngineer");
      expect(activeSessionCount()).toBe(MAX_CONCURRENT_SESSIONS * 2);
      expect(activeSessionCount("developer")).toBe(MAX_CONCURRENT_SESSIONS);
      expect(activeSessionCount("appEngineer")).toBe(MAX_CONCURRENT_SESSIONS);
    });

    it("sustained logins by one account leave the other's count untouched", () => {
      fill("appEngineer");
      for (let i = 0; i < 100; i++) registerSession(`dev-burst-${i}`, "developer");
      expect(activeSessionCount("appEngineer")).toBe(MAX_CONCURRENT_SESSIONS);
      expect(activeSessionCount("developer")).toBe(MAX_CONCURRENT_SESSIONS);
    });
  });
});
