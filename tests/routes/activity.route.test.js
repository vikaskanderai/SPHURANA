import { describe, it, expect, vi, beforeEach } from "vitest";
import express from "express";
import request from "supertest";

const mockGetConnection = vi.fn();
vi.mock("../../server/connectionStore.js", () => ({
  getConnection: (...a) => mockGetConnection(...a),
}));

const { activityRouter } = await import("../../server/routes/activity.js");

function buildApp() {
  const app = express();
  app.use(express.json());
  app.use("/api/activity", activityRouter);
  return app;
}

describe("GET /api/activity", () => {
  beforeEach(() => mockGetConnection.mockReset());

  it("returns 409 when there is no active primary connection", async () => {
    mockGetConnection.mockReturnValue(undefined);
    const res = await request(buildApp()).get("/api/activity");
    expect(res.status).toBe(409);
    expect(res.body.error).toMatch(/no active database connection/i);
  });

  it("shapes null user/db/query to empty strings, null wait to '—', and null dur to '—'", async () => {
    const pool = { query: vi.fn().mockResolvedValue({ rows: [
      { pid: 100, user: null, db: null, state: "idle", wait: null, query: null, dur_seconds: null },
    ] }) };
    mockGetConnection.mockReturnValue({ pool });
    const res = await request(buildApp()).get("/api/activity");
    expect(res.status).toBe(200);
    expect(res.body).toEqual([{ pid: 100, user: "", db: "", state: "idle", wait: "—", query: "", dur: "—" }]);
  });

  // Regression coverage for a real, reproduced process crash: Sphurana's own
  // pooled connections (other than whichever one happens to be running this
  // very query) look like ordinary idle sessions in Activity Monitor and
  // could be selected for termination — terminating one crashed the whole
  // backend outright (an unhandled 'error' event on the pool). Excluding
  // Sphurana's own application_name from the query keeps them off the list
  // entirely, so they can never be targeted through the UI in the first place.
  it("excludes Sphurana's own connections from the query (application_name filter)", async () => {
    const pool = { query: vi.fn().mockResolvedValue({ rows: [] }) };
    mockGetConnection.mockReturnValue({ pool });
    await request(buildApp()).get("/api/activity");
    const sql = pool.query.mock.calls[0][0];
    expect(sql).toMatch(/application_name\s*<>\s*'sphurana'/);
  });

  it("includes backendStart in the response (Postgres's own per-session identifier, used to disambiguate a reused pid)", async () => {
    const pool = { query: vi.fn().mockResolvedValue({ rows: [
      { pid: 103, backend_start: "2026-09-17T00:00:00.000Z", user: "carol", db: "app", state: "idle", wait: null, query: null, dur_seconds: null },
    ] }) };
    mockGetConnection.mockReturnValue({ pool });
    const res = await request(buildApp()).get("/api/activity");
    expect(res.body[0].backendStart).toBe("2026-09-17T00:00:00.000Z");
  });

  it("formats a non-null duration in seconds with an 's' suffix", async () => {
    const pool = { query: vi.fn().mockResolvedValue({ rows: [
      { pid: 101, user: "alice", db: "app", state: "active", wait: null, query: "SELECT 1", dur_seconds: "3.2" },
    ] }) };
    mockGetConnection.mockReturnValue({ pool });
    const res = await request(buildApp()).get("/api/activity");
    expect(res.body[0].dur).toBe("3.2s");
  });

  it("passes through a non-null 'wait' value (e.g. 'Lock:relation') unchanged", async () => {
    const pool = { query: vi.fn().mockResolvedValue({ rows: [
      { pid: 102, user: "bob", db: "app", state: "waiting", wait: "Lock:relation", query: "UPDATE t SET x=1", dur_seconds: "0.5" },
    ] }) };
    mockGetConnection.mockReturnValue({ pool });
    const res = await request(buildApp()).get("/api/activity");
    expect(res.body[0].wait).toBe("Lock:relation");
  });

  it("returns 500 with the DB error message if the query fails", async () => {
    const pool = { query: vi.fn().mockRejectedValue(new Error("connection terminated unexpectedly")) };
    mockGetConnection.mockReturnValue({ pool });
    const res = await request(buildApp()).get("/api/activity");
    expect(res.status).toBe(500);
    expect(res.body.error).toBe("connection terminated unexpectedly");
  });
});

describe("POST /api/activity/:pid/terminate", () => {
  beforeEach(() => mockGetConnection.mockReset());

  it("returns 409 when there is no active primary connection", async () => {
    mockGetConnection.mockReturnValue(undefined);
    const res = await request(buildApp()).post("/api/activity/123/terminate");
    expect(res.status).toBe(409);
  });

  it("rejects a non-numeric pid with 400 without touching the database", async () => {
    const pool = { query: vi.fn() };
    mockGetConnection.mockReturnValue({ pool });
    const res = await request(buildApp()).post("/api/activity/not-a-pid/terminate");
    expect(res.status).toBe(400);
    expect(res.body.error).toBe("Invalid pid.");
    expect(pool.query).not.toHaveBeenCalled();
  });

  it("rejects a non-integer pid like 12.5 with 400", async () => {
    const pool = { query: vi.fn() };
    mockGetConnection.mockReturnValue({ pool });
    const res = await request(buildApp()).post("/api/activity/12.5/terminate");
    expect(res.status).toBe(400);
    expect(pool.query).not.toHaveBeenCalled();
  });

  // Regression coverage for a real security gap: terminate used to fall back
  // to an unguarded `pg_terminate_backend($1)` on ANY pid whenever the
  // client simply omitted backendStart — no evidence required that the
  // client had ever actually observed that session via GET /activity first.
  // backendStart is now mandatory; this doesn't restrict *which* sessions can
  // be killed (this is an ops console — that's the point of Activity
  // Monitor), but it does mean a blind/scripted "kill this pid" request with
  // no prior observation is refused outright.
  describe("backendStart is now required (no more blind pg_terminate_backend(pid) fallback)", () => {
    it("returns 400 and never touches the database when backendStart is omitted entirely", async () => {
      const pool = { query: vi.fn() };
      mockGetConnection.mockReturnValue({ pool });
      const res = await request(buildApp()).post("/api/activity/4321/terminate").send({});
      expect(res.status).toBe(400);
      expect(res.body.error).toMatch(/backendStart is required/i);
      expect(pool.query).not.toHaveBeenCalled();
    });

    it("returns 400 when no body is sent at all", async () => {
      const pool = { query: vi.fn() };
      mockGetConnection.mockReturnValue({ pool });
      const res = await request(buildApp()).post("/api/activity/4321/terminate");
      expect(res.status).toBe(400);
      expect(pool.query).not.toHaveBeenCalled();
    });

    it("returns 400 when backendStart is an empty string", async () => {
      const pool = { query: vi.fn() };
      mockGetConnection.mockReturnValue({ pool });
      const res = await request(buildApp()).post("/api/activity/4321/terminate").send({ backendStart: "" });
      expect(res.status).toBe(400);
      expect(pool.query).not.toHaveBeenCalled();
    });

    it("returns 400 when backendStart is not a string (e.g. a number or object)", async () => {
      const pool = { query: vi.fn() };
      mockGetConnection.mockReturnValue({ pool });
      const res = await request(buildApp()).post("/api/activity/4321/terminate").send({ backendStart: 12345 });
      expect(res.status).toBe(400);
      expect(pool.query).not.toHaveBeenCalled();
    });
  });

  // Regression coverage for a real bug: pids get reused, and the UI's 3s
  // confirm window (against a table that auto-refreshes every 2s) is enough
  // time for the session at a pid to have ended and an unrelated new one to
  // take the same pid before a confirming click lands. Without verifying
  // backend_start server-side, a stale confirmation could silently kill the
  // wrong session.
  describe("with backendStart supplied (pid-reuse protection)", () => {
    it("scopes the terminate query to (pid AND backend_start), excluding Sphurana's own connections", async () => {
      const pool = { query: vi.fn().mockResolvedValue({ rows: [{ ok: true }] }) };
      mockGetConnection.mockReturnValue({ pool });
      const res = await request(buildApp())
        .post("/api/activity/4321/terminate")
        .send({ backendStart: "2026-09-17T00:00:00.000Z" });
      expect(res.status).toBe(200);
      expect(res.body).toEqual({ ok: true });
      const [sql, params] = pool.query.mock.calls[0];
      expect(sql).toMatch(/pid = \$1/);
      expect(sql).toMatch(/backend_start = \$2::timestamptz/);
      expect(sql).toMatch(/application_name\s*<>\s*'sphurana'/);
      expect(params).toEqual([4321, "2026-09-17T00:00:00.000Z"]);
    });

    // Regression test for a real bug caught live: Postgres's backend_start
    // has microsecond precision, but a JS Date (and JSON's ISO output) only
    // has millisecond precision — round-tripping backendStart through a
    // Date would silently truncate ".240671" to ".240" and the comparison
    // would never match a real session. GET / fixes this by casting
    // backend_start::text so it's carried as an opaque, full-precision
    // string end-to-end and never passed through a JS Date at all.
    it("passes a microsecond-precision backendStart through byte-for-byte, never rounding it via a JS Date", async () => {
      const pool = { query: vi.fn().mockResolvedValue({ rows: [{ ok: true }] }) };
      mockGetConnection.mockReturnValue({ pool });
      const preciseValue = "2026-09-17 00:44:57.240671+05:30";
      await request(buildApp()).post("/api/activity/18422/terminate").send({ backendStart: preciseValue });
      expect(pool.query.mock.calls[0][1]).toEqual([18422, preciseValue]);
    });

    it("returns 409 and does not report success when no row matches (the pid was reused by a different session)", async () => {
      const pool = { query: vi.fn().mockResolvedValue({ rows: [] }) };
      mockGetConnection.mockReturnValue({ pool });
      const res = await request(buildApp())
        .post("/api/activity/4321/terminate")
        .send({ backendStart: "2026-09-17T00:00:00.000Z" });
      expect(res.status).toBe(409);
      expect(res.body.ok).toBe(false);
      expect(res.body.error).toMatch(/already ended|different session/i);
      // Only the one guarded query should ever run.
      expect(pool.query).toHaveBeenCalledTimes(1);
    });

    it("returns 409 (not a crash) when pid+backendStart resolve to one of Sphurana's own connections", async () => {
      // The application_name exclusion in the SQL means a Sphurana backend
      // never matches, so this looks identical to "already ended" from the
      // route's perspective — which is exactly the safe outcome: refused,
      // not terminated, and never an unhandled pool error either.
      const pool = { query: vi.fn().mockResolvedValue({ rows: [] }) };
      mockGetConnection.mockReturnValue({ pool });
      const res = await request(buildApp())
        .post("/api/activity/4321/terminate")
        .send({ backendStart: "2026-09-17T00:00:00.000Z" });
      expect(res.status).toBe(409);
      expect(res.body.ok).toBe(false);
    });

    it("accepts pid 0 as a valid (if unusual) integer rather than treating it as falsy/invalid", async () => {
      const pool = { query: vi.fn().mockResolvedValue({ rows: [{ ok: true }] }) };
      mockGetConnection.mockReturnValue({ pool });
      const res = await request(buildApp())
        .post("/api/activity/0/terminate")
        .send({ backendStart: "2026-09-17T00:00:00.000Z" });
      expect(res.status).toBe(200);
      expect(pool.query.mock.calls[0][1]).toEqual([0, "2026-09-17T00:00:00.000Z"]);
    });

    it("does NOT tag the terminate query as internal (kill actions must stay visible in the query log as an audit trail)", async () => {
      const pool = { query: vi.fn().mockResolvedValue({ rows: [{ ok: true }] }) };
      mockGetConnection.mockReturnValue({ pool });
      await request(buildApp()).post("/api/activity/1/terminate").send({ backendStart: "2026-09-17T00:00:00.000Z" });
      const calledSql = pool.query.mock.calls[0][0];
      expect(calledSql).not.toContain("sphurana:internal");
    });

    it("reports ok:false (not an error) when pg_terminate_backend returns false", async () => {
      const pool = { query: vi.fn().mockResolvedValue({ rows: [{ ok: false }] }) };
      mockGetConnection.mockReturnValue({ pool });
      const res = await request(buildApp())
        .post("/api/activity/4321/terminate")
        .send({ backendStart: "2026-09-17T00:00:00.000Z" });
      expect(res.status).toBe(200);
      expect(res.body).toEqual({ ok: false });
    });
  });
});
