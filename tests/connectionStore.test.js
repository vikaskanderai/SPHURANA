import { describe, it, expect, vi, beforeEach } from "vitest";
import {
  getConnections,
  getConnection,
  setConnection,
  closeConnection,
  closeAllConnections,
  getTrackedSessionIds,
  ConnectionLimitError,
  MAX_CONNECTIONS_PER_SESSION,
  MAX_TOTAL_BACKENDS,
  totalBackendsInUse,
  _resetForTests,
} from "../server/connectionStore.js";

// `max` matters now that the store caps total backends rather than pools —
// a pool without one is assumed to be pg's default of 10, which would make
// these fixtures eat the whole global budget.
function fakePool(max = 1) {
  return { end: vi.fn().mockResolvedValue(undefined), options: { max } };
}

describe("connectionStore", () => {
  const sessionId = "sess-1";

  beforeEach(() => _resetForTests());

  it("getConnections returns an empty object for a brand-new session and persists it", () => {
    const conns = getConnections("new-session");
    expect(conns).toEqual({});
    // Same backing object is returned on a second call, not a fresh {} each time.
    expect(getConnections("new-session")).toBe(conns);
  });

  it("setConnection stores a connection retrievable by name", () => {
    const pool = fakePool();
    setConnection(sessionId, "primary", { pool, meta: { name: "primary" } });
    expect(getConnection(sessionId, "primary").pool).toBe(pool);
  });

  it("getConnection returns undefined for a name that was never set", () => {
    expect(getConnection(sessionId, "does-not-exist")).toBeUndefined();
  });

  it("closeConnection ends the pool and removes the entry", async () => {
    const pool = fakePool();
    setConnection(sessionId, "primary", { pool, meta: {} });
    await closeConnection(sessionId, "primary");
    expect(pool.end).toHaveBeenCalledTimes(1);
    expect(getConnection(sessionId, "primary")).toBeUndefined();
  });

  it("closeConnection is a no-op (does not throw) for a name that isn't connected", async () => {
    await expect(closeConnection(sessionId, "ghost")).resolves.toBeUndefined();
  });

  it("closeConnection swallows a pool.end() rejection instead of throwing", async () => {
    const pool = { end: vi.fn().mockRejectedValue(new Error("boom")) };
    setConnection(sessionId, "flaky", { pool, meta: {} });
    await expect(closeConnection(sessionId, "flaky")).resolves.toBeUndefined();
    expect(getConnection(sessionId, "flaky")).toBeUndefined();
  });

  it("closeAllConnections ends every pool for the session and clears the session entirely", async () => {
    const poolA = fakePool();
    const poolB = fakePool();
    setConnection(sessionId, "primary", { pool: poolA, meta: {} });
    setConnection(sessionId, "schema:otherdb", { pool: poolB, meta: {} });

    await closeAllConnections(sessionId);

    expect(poolA.end).toHaveBeenCalledTimes(1);
    expect(poolB.end).toHaveBeenCalledTimes(1);
    // A fresh call after closeAllConnections should hand back a brand-new {},
    // proving the whole session entry (not just its connections) was dropped.
    const fresh = getConnections(sessionId);
    expect(fresh).toEqual({});
  });

  it("does not cross-contaminate connections stored under different session ids", () => {
    setConnection("session-A", "primary", { pool: fakePool(), meta: { tag: "A" } });
    setConnection("session-B", "primary", { pool: fakePool(), meta: { tag: "B" } });
    expect(getConnection("session-A", "primary").meta.tag).toBe("A");
    expect(getConnection("session-B", "primary").meta.tag).toBe("B");
  });

  // Regression coverage for a real, reproduced resource-exhaustion bug: a
  // session could open an unbounded number of named connections (each a
  // real pg.Pool with several live backends) — one session opening ~40 named
  // connections pushed a real Postgres server well past a realistic
  // max_connections before anything else in this app would have stopped it.
  describe(`connection cap (${MAX_CONNECTIONS_PER_SESSION} per session)`, () => {
    it(`allows exactly ${MAX_CONNECTIONS_PER_SESSION} distinctly-named connections`, () => {
      const capSession = "cap-test-exact";
      for (let i = 0; i < MAX_CONNECTIONS_PER_SESSION; i++) {
        expect(() => setConnection(capSession, `conn-${i}`, { pool: fakePool(), meta: {} })).not.toThrow();
      }
      expect(Object.keys(getConnections(capSession))).toHaveLength(MAX_CONNECTIONS_PER_SESSION);
    });

    it(`throws ConnectionLimitError on the (${MAX_CONNECTIONS_PER_SESSION + 1})th distinctly-named connection`, () => {
      const capSession = "cap-test-exceed";
      for (let i = 0; i < MAX_CONNECTIONS_PER_SESSION; i++) {
        setConnection(capSession, `conn-${i}`, { pool: fakePool(), meta: {} });
      }
      expect(() => setConnection(capSession, "one-too-many", { pool: fakePool(), meta: {} })).toThrow(ConnectionLimitError);
      // The rejected connection must never have been stored.
      expect(getConnection(capSession, "one-too-many")).toBeUndefined();
      expect(Object.keys(getConnections(capSession))).toHaveLength(MAX_CONNECTIONS_PER_SESSION);
    });

    it("replacing an EXISTING name at the cap is allowed — it isn't growth", () => {
      const capSession = "cap-test-replace";
      for (let i = 0; i < MAX_CONNECTIONS_PER_SESSION; i++) {
        setConnection(capSession, `conn-${i}`, { pool: fakePool(), meta: {} });
      }
      const replacement = fakePool();
      expect(() => setConnection(capSession, "conn-0", { pool: replacement, meta: {} })).not.toThrow();
      expect(getConnection(capSession, "conn-0").pool).toBe(replacement);
      expect(Object.keys(getConnections(capSession))).toHaveLength(MAX_CONNECTIONS_PER_SESSION);
    });

    it("closing a connection frees up room under the cap for a new one", () => {
      const capSession = "cap-test-close-then-add";
      for (let i = 0; i < MAX_CONNECTIONS_PER_SESSION; i++) {
        setConnection(capSession, `conn-${i}`, { pool: fakePool(), meta: {} });
      }
      delete getConnections(capSession)["conn-0"]; // simulate closeConnection's removal without the async .end() noise
      expect(() => setConnection(capSession, "conn-new", { pool: fakePool(), meta: {} })).not.toThrow();
    });

    it("the cap is scoped per-session — a different session starts with its own fresh budget", () => {
      const capSession = "cap-test-scope-a";
      for (let i = 0; i < MAX_CONNECTIONS_PER_SESSION; i++) {
        setConnection(capSession, `conn-${i}`, { pool: fakePool(), meta: {} });
      }
      expect(() => setConnection("cap-test-scope-b", "primary", { pool: fakePool(), meta: {} })).not.toThrow();
    });
  });

  // Regression coverage for a real, reproduced exhaustion: the per-session
  // cap bounds one session and nothing else. With a single shared credential
  // and no limit on concurrent sessions, N sessions x 10 pools still drove a
  // real Postgres (max_connections=50) to "FATAL: sorry, too many clients
  // already" and locked unrelated clients out of the database. The bound that
  // matters is global, and counted in backends — a pool is up to `max` of
  // them, not one.
  describe(`global backend cap (${MAX_TOTAL_BACKENDS} across all sessions)`, () => {
    it("counts a pool's configured max, not the pool itself, as its cost", () => {
      setConnection("cost-a", "primary", { pool: fakePool(5), meta: {} });
      setConnection("cost-b", "primary", { pool: fakePool(3), meta: {} });
      expect(totalBackendsInUse()).toBe(8);
    });

    it("assumes pg's default of 10 for a pool that declares no max, rather than undercounting it as 1", () => {
      setConnection("cost-unknown", "primary", { pool: { end: vi.fn() }, meta: {} });
      expect(totalBackendsInUse()).toBe(10);
    });

    it("stops many sessions from collectively exceeding the cap, even though each is under its own per-session limit", () => {
      let opened = 0;
      expect(() => {
        for (let s = 0; s < 50; s++) {
          for (let c = 0; c < MAX_CONNECTIONS_PER_SESSION; c++) {
            setConnection(`sess-${s}`, `conn-${c}`, { pool: fakePool(5), meta: {} });
            opened++;
          }
        }
      }).toThrow(ConnectionLimitError);

      expect(opened * 5).toBeLessThanOrEqual(MAX_TOTAL_BACKENDS);
      expect(totalBackendsInUse()).toBeLessThanOrEqual(MAX_TOTAL_BACKENDS);
    });

    it("allows a connection that exactly reaches the cap, and refuses the one after it", () => {
      const perPool = 5;
      const fits = MAX_TOTAL_BACKENDS / perPool;
      for (let i = 0; i < fits; i++) {
        setConnection("exact", `conn-${i}`, { pool: fakePool(perPool), meta: {} });
      }
      expect(totalBackendsInUse()).toBe(MAX_TOTAL_BACKENDS);
      expect(() => setConnection("exact-other", "one-more", { pool: fakePool(1), meta: {} }))
        .toThrow(/maximum of \d+ database connections across all sessions/i);
    });

    it("charges only the net change when replacing an existing name, so swapping a pool at the cap still works", () => {
      setConnection("swap", "primary", { pool: fakePool(MAX_TOTAL_BACKENDS), meta: {} });
      expect(totalBackendsInUse()).toBe(MAX_TOTAL_BACKENDS);
      // Reconnecting "primary" releases the old pool's budget as it takes the new one's.
      const replacement = fakePool(MAX_TOTAL_BACKENDS);
      expect(() => setConnection("swap", "primary", { pool: replacement, meta: {} })).not.toThrow();
      expect(totalBackendsInUse()).toBe(MAX_TOTAL_BACKENDS);
    });

    it("frees budget again once a session's connections are closed", async () => {
      // Spread across sessions, since one session would hit its own cap first.
      const perSession = MAX_CONNECTIONS_PER_SESSION;
      const hogs = MAX_TOTAL_BACKENDS / perSession;
      for (let s = 0; s < hogs; s++) {
        for (let i = 0; i < perSession; i++) {
          setConnection(`hog-${s}`, `conn-${i}`, { pool: fakePool(1), meta: {} });
        }
      }
      expect(totalBackendsInUse()).toBe(MAX_TOTAL_BACKENDS);
      expect(() => setConnection("other", "primary", { pool: fakePool(1), meta: {} })).toThrow(ConnectionLimitError);

      await closeAllConnections("hog-0");
      expect(totalBackendsInUse()).toBe(MAX_TOTAL_BACKENDS - perSession);
      expect(() => setConnection("other", "primary", { pool: fakePool(1), meta: {} })).not.toThrow();
    });
  });

  describe("getTrackedSessionIds", () => {
    it("includes a session the moment it's queried, even with no real connection set", () => {
      getConnections("watchdog-track-empty");
      expect(getTrackedSessionIds()).toContain("watchdog-track-empty");
    });

    it("includes a session that has a real connection", () => {
      setConnection("watchdog-track-real", "primary", { pool: fakePool(), meta: {} });
      expect(getTrackedSessionIds()).toContain("watchdog-track-real");
    });

    it("no longer includes a session after closeAllConnections", async () => {
      setConnection("watchdog-track-removed", "primary", { pool: fakePool(), meta: {} });
      expect(getTrackedSessionIds()).toContain("watchdog-track-removed");
      await closeAllConnections("watchdog-track-removed");
      expect(getTrackedSessionIds()).not.toContain("watchdog-track-removed");
    });
  });
});
