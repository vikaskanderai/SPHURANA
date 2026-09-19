import { describe, it, expect, vi, beforeEach } from "vitest";
import express from "express";
import request from "supertest";

const mockGetConnection = vi.fn();
vi.mock("../../server/connectionStore.js", () => ({
  getConnection: (...a) => mockGetConnection(...a),
}));

// logStreamStore.js and logStreamTargets.js are used for real (not mocked) —
// both are simple synchronous in-memory stores, and using the real ones is
// what actually proves setLogStream() only ever gets called once per race,
// not just that the mock was invoked correctly.
const { logStreamRouter } = await import("../../server/routes/logStream.js");
const { getLogStream } = await import("../../server/logStreamStore.js");
const { _resetForTests: resetTargets } = await import("../../server/logStreamTargets.js");

// logStreamStore.js is a real, module-global Map with no reset-for-tests
// export — each test uses its own unique session id so a prior test's
// now-active stream entry can't leak into a later test's assertions.
function buildApp(sessionId) {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => { req.sessionID = sessionId; next(); });
  app.use("/api/logstream", logStreamRouter);
  return app;
}

// A pool.connect() that resolves only after a macrotask delay, widening the
// async gap between the route's getLogStream() check and its eventual
// setLogStream() call — exactly the TOCTOU window this fix closes. Each
// call gets its own independent fake client so two concurrent requests
// genuinely racing (rather than one being serialized behind the other by
// some other accident) is unambiguous from the assertions.
function makePool() {
  let connectCalls = 0;
  const clients = [];
  return {
    connectCallCount: () => connectCalls,
    clients,
    pool: {
      connect: vi.fn(() => {
        connectCalls++;
        const client = {
          released: false,
          query: vi.fn(async (sql) => {
            if (sql.includes("is_superuser")) return { rows: [{ is_superuser: true }] };
            if (sql.includes("pg_control_system()")) return { rows: [{ system_identifier: "sysid-race-test" }] };
            if (sql.includes("current_setting('log_min_duration_statement')")) {
              return { rows: [{
                log_min_duration_statement: "-1",
                log_line_prefix: "%m ",
                logging_collector: "on",
                postmaster_start: "2026-01-01T00:00:00Z",
              }] };
            }
            if (sql.includes("pg_backend_pid()")) return { rows: [{ pid: 12345 + connectCalls }] };
            if (sql.includes("format('ALTER SYSTEM SET")) return { rows: [{ sql: "-- noop" }] };
            if (sql.includes("pg_current_logfile")) return { rows: [{ filename: "log/f.log", size: 0 }] };
            return { rows: [] };
          }),
          release: vi.fn(function () { this.released = true; }),
        };
        clients.push(client);
        return new Promise(resolve => setTimeout(() => resolve(client), 20));
      }),
    },
  };
}

describe("POST /api/logstream/start — TOCTOU race between two concurrent requests for the same session", () => {
  beforeEach(() => {
    mockGetConnection.mockReset();
    resetTargets();
  });

  // Regression coverage for a real bug: getLogStream()'s check and the
  // eventual setLogStream() call are separated by several awaits
  // (pool.connect, multiple queries, claimTarget's ALTER SYSTEMs). Two
  // concurrent /start requests for the SAME session could both pass the
  // check before either set anything — both would check out a client, and
  // whichever set second would silently orphan the first client (leaked
  // forever, since nothing keeps a reference to release it).
  it("only one of two concurrent /start requests actually starts a stream — the other is refused with 409 immediately, no client leaked", async () => {
    const fake = makePool();
    mockGetConnection.mockReturnValue({ pool: fake.pool });
    const app = buildApp("race-session-1");

    const [resA, resB] = await Promise.all([
      request(app).post("/api/logstream/start"),
      request(app).post("/api/logstream/start"),
    ]);

    const statuses = [resA.status, resB.status].sort();
    // One succeeds (200 active), the other is refused outright (409) —
    // never both succeeding, and never a 500 from some downstream collision.
    expect(statuses).toEqual([200, 409]);

    // Only ONE pool.connect() ever happened — the second request was
    // refused by the synchronous guard before it ever reached that await,
    // so it never checked out (and therefore never leaked) a client.
    expect(fake.connectCallCount()).toBe(1);

    // Exactly one log stream entry actually exists for this session.
    expect(getLogStream("race-session-1")).not.toBeNull();
  });

  it("after the race resolves, a genuinely new /start attempt for the same session is still refused (stream is really active, not stuck mid-race)", async () => {
    const fake = makePool();
    mockGetConnection.mockReturnValue({ pool: fake.pool });
    const app = buildApp("race-session-2");

    await Promise.all([
      request(app).post("/api/logstream/start"),
      request(app).post("/api/logstream/start"),
    ]);

    const res = await request(app).post("/api/logstream/start");
    expect(res.status).toBe(409);
    // Still only the one connection from the original race — this third
    // attempt was refused by the ordinary "already active" check, not by
    // the in-progress guard, and never opened a second client either.
    expect(fake.connectCallCount()).toBe(1);
  });
});
