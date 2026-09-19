import { describe, it, expect, vi } from "vitest";
import { setConnection, getConnections } from "../server/connectionStore.js";
import { sweepOnce } from "../server/connectionPoolWatchdog.js";

function fakeConn() {
  const pool = { end: vi.fn().mockResolvedValue(undefined) };
  return { pool, meta: {} };
}

// A fake session store just needs to implement .all(callback) the way
// express-session's Store interface (and MemoryStore specifically) does:
// callback(err, sessionsById).
function fakeSessionStore(validSessionIds) {
  return {
    all: (cb) => cb(null, Object.fromEntries(validSessionIds.map((id) => [id, {}]))),
  };
}

describe("connection pool watchdog sweepOnce", () => {
  it("closes connections for a tracked session no longer present in the session store", async () => {
    const aliveConn = fakeConn();
    const staleConn = fakeConn();
    setConnection("watchdog-alive", "primary", aliveConn);
    setConnection("watchdog-stale", "primary", staleConn);

    const closed = await sweepOnce(fakeSessionStore(["watchdog-alive"]));

    expect(closed).toContain("watchdog-stale");
    expect(closed).not.toContain("watchdog-alive");
    expect(staleConn.pool.end).toHaveBeenCalledTimes(1);
    expect(aliveConn.pool.end).not.toHaveBeenCalled();
    expect(getConnections("watchdog-stale")).toEqual({});
    expect(Object.keys(getConnections("watchdog-alive"))).toEqual(["primary"]);
  });

  it("closes nothing when every tracked session is still valid", async () => {
    const conn = fakeConn();
    setConnection("watchdog-still-valid", "primary", conn);

    const closed = await sweepOnce(fakeSessionStore(["watchdog-still-valid"]));

    expect(closed).not.toContain("watchdog-still-valid");
    expect(conn.pool.end).not.toHaveBeenCalled();
  });

  it("resolves to an empty array and closes nothing if the session store errors", async () => {
    const conn = fakeConn();
    setConnection("watchdog-store-error", "primary", conn);
    const erroringStore = { all: (cb) => cb(new Error("store unavailable"), null) };

    const closed = await sweepOnce(erroringStore);

    expect(closed).toEqual([]);
    expect(conn.pool.end).not.toHaveBeenCalled();
  });

  it("awaits cleanup before resolving — a caller can rely on the sweep having actually finished", async () => {
    let cleanupFinished = false;
    const slowPool = {
      end: vi.fn().mockImplementation(() => new Promise((resolve) => {
        setTimeout(() => { cleanupFinished = true; resolve(); }, 10);
      })),
    };
    setConnection("watchdog-slow-cleanup", "primary", { pool: slowPool, meta: {} });

    await sweepOnce(fakeSessionStore([]));

    expect(cleanupFinished).toBe(true);
  });
});
