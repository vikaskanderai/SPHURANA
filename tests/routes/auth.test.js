import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import express from "express";
import session from "express-session";
import request from "supertest";

const mockCloseAllConnections = vi.fn().mockResolvedValue(undefined);
vi.mock("../../server/connectionStore.js", () => ({
  closeAllConnections: (...a) => mockCloseAllConnections(...a),
}));

const mockGetLogStream = vi.fn().mockReturnValue(null);
vi.mock("../../server/logStreamStore.js", () => ({
  getLogStream: (...a) => mockGetLogStream(...a),
}));

const mockStopInternal = vi.fn().mockResolvedValue(undefined);
vi.mock("../../server/routes/logStream.js", () => ({
  stopInternal: (...a) => mockStopInternal(...a),
}));

const { authRouter, requireAuth } = await import("../../server/routes/auth.js");
const { _resetForTests: resetLockout } = await import("../../server/loginLockout.js");
const {
  activeSessionCount,
  MAX_CONCURRENT_SESSIONS,
  _resetForTests: resetSessions,
} = await import("../../server/activeSessions.js");

function buildApp() {
  const app = express();
  // Matches server/index.js exactly — trust proxy must be set the same way
  // in tests as in production, or a test could pass/fail for reasons that
  // have nothing to do with the real deployment's behavior.
  app.set("trust proxy", "loopback");
  app.use(express.json());
  app.use(session({ secret: "test-secret", resave: false, saveUninitialized: false }));
  app.use("/api/auth", authRouter);
  app.get("/api/protected", requireAuth, (req, res) => res.json({ secret: 42 }));
  return app;
}

describe("auth routes", () => {
  const ORIGINAL_ENV = { ...process.env };

  beforeEach(() => {
    process.env.SPHURANA_DEV_PASSWORD = "correct-horse";
    process.env.SPHURANA_APP_PASSWORD = "app-secret";
    mockCloseAllConnections.mockClear();
    mockGetLogStream.mockClear().mockReturnValue(null);
    mockStopInternal.mockClear();
    resetLockout();
    resetSessions();
  });

  afterEach(() => {
    process.env = { ...ORIGINAL_ENV };
  });

  it("POST /login rejects a request missing username or password with 400", async () => {
    const app = buildApp();
    const res = await request(app).post("/api/auth/login").send({ username: "Sphurana_dev" });
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/required/i);
  });

  it("POST /login rejects wrong credentials with 401 and a generic error (no username enumeration)", async () => {
    const app = buildApp();
    const res = await request(app).post("/api/auth/login").send({ username: "Sphurana_dev", password: "wrong" });
    expect(res.status).toBe(401);
    expect(res.body.error).toBe("Invalid username or password.");
  });

  it("POST /login rejects a correct username with wrong password the same as an unknown username (401, same message)", async () => {
    const app = buildApp();
    const badUser = await request(app).post("/api/auth/login").send({ username: "nobody", password: "correct-horse" });
    const badPass = await request(app).post("/api/auth/login").send({ username: "Sphurana_dev", password: "nope" });
    expect(badUser.status).toBe(401);
    expect(badPass.status).toBe(401);
    expect(badUser.body.error).toBe(badPass.body.error);
  });

  it("POST /login succeeds with correct credentials and sets a session cookie", async () => {
    const app = buildApp();
    const res = await request(app).post("/api/auth/login").send({ username: "Sphurana_dev", password: "correct-horse" });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      ok: true,
      user: "Sphurana_dev",
      role: "developer",
      isDeveloper: true,
      screens: expect.arrayContaining(["activity", "querylog", "scriptgen", "diff"]),
    });
    expect(res.headers["set-cookie"]).toBeDefined();
  });

  it("GET /me reports authenticated:false with no session", async () => {
    const app = buildApp();
    const res = await request(app).get("/api/auth/me");
    expect(res.body).toEqual({ authenticated: false });
  });

  it("GET /me reports authenticated:true after a successful login, using the same session cookie", async () => {
    const app = buildApp();
    const agent = request.agent(app);
    await agent.post("/api/auth/login").send({ username: "Sphurana_dev", password: "correct-horse" });
    const res = await agent.get("/api/auth/me");
    expect(res.body).toMatchObject({ authenticated: true, user: "Sphurana_dev", role: "developer" });
  });

  it("requireAuth blocks an unauthenticated request to a protected route with 401", async () => {
    const app = buildApp();
    const res = await request(app).get("/api/protected");
    expect(res.status).toBe(401);
    expect(res.body.error).toBe("Not signed in.");
  });

  it("requireAuth allows an authenticated request through", async () => {
    const app = buildApp();
    const agent = request.agent(app);
    await agent.post("/api/auth/login").send({ username: "Sphurana_dev", password: "correct-horse" });
    const res = await agent.get("/api/protected");
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ secret: 42 });
  });

  it("POST /logout tears down connections and destroys the session (subsequent /me is unauthenticated)", async () => {
    const app = buildApp();
    const agent = request.agent(app);
    await agent.post("/api/auth/login").send({ username: "Sphurana_dev", password: "correct-horse" });

    const logoutRes = await agent.post("/api/auth/logout");
    expect(logoutRes.status).toBe(200);
    expect(logoutRes.body).toEqual({ ok: true });
    expect(mockCloseAllConnections).toHaveBeenCalledTimes(1);

    const meRes = await agent.get("/api/auth/me");
    expect(meRes.body).toEqual({ authenticated: false });
  });

  it("POST /logout stops an active log stream before closing connections (ordering matters — pool.end() would hang otherwise)", async () => {
    const fakeStream = { status: "active" };
    mockGetLogStream.mockReturnValue(fakeStream);
    const app = buildApp();
    const agent = request.agent(app);
    await agent.post("/api/auth/login").send({ username: "Sphurana_dev", password: "correct-horse" });
    await agent.post("/api/auth/logout");
    expect(mockStopInternal).toHaveBeenCalledWith(expect.any(String), fakeStream);
  });

  it("empty-string username/password is treated as missing, not as a login attempt against .env", async () => {
    const app = buildApp();
    const res = await request(app).post("/api/auth/login").send({ username: "", password: "" });
    expect(res.status).toBe(400);
  });

  // Brute-force protection here QUEUES rather than refuses. With only one
  // real account, any throttle that turns an attempt away also turns the
  // real operator away: a third party who never guesses correctly can still
  // make valid credentials come back as an error just by failing from the
  // same apparent IP. So a throttled attempt now waits its turn and is then
  // genuinely evaluated — a correct password always succeeds, it just
  // arrives late. The spacing curve and the per-IP serialization that keeps
  // this from being a free pass for attackers are covered in
  // tests/loginLockout.test.js; these cover the route wiring.
  describe("brute-force protection (queued, never refuses valid credentials)", () => {
    it("the first 4 attempts are evaluated immediately, with no queueing", async () => {
      const app = buildApp();
      const started = Date.now();
      for (let i = 0; i < 4; i++) {
        const res = await request(app).post("/api/auth/login").send({ username: "Sphurana_dev", password: "wrong" });
        expect(res.status).toBe(401);
      }
      expect(Date.now() - started).toBeLessThan(1000);
    });

    // The reported flaw, directly: six bad attempts from one client used to
    // make the real operator's CORRECT password come back 429. It must come
    // back 200 — late is fine, denied is not.
    it("REGRESSION: a correct password is still accepted after another client's failures from the same IP", async () => {
      const app = buildApp();
      for (let i = 0; i < 4; i++) {
        await request(app)
          .post("/api/auth/login")
          .set("X-Forwarded-For", "10.0.0.99")
          .send({ username: "Sphurana_dev", password: "wrong" });
      }

      const started = Date.now();
      const operator = await request(app)
        .post("/api/auth/login")
        .set("X-Forwarded-For", "10.0.0.99")
        .send({ username: "Sphurana_dev", password: "correct-horse" });

      expect(operator.status).toBe(200);
      expect(operator.body).toMatchObject({ ok: true, user: "Sphurana_dev" });
      // ...and it genuinely waited its turn rather than skipping the queue,
      // which is what keeps this from just being "the throttle was removed".
      expect(Date.now() - started).toBeGreaterThanOrEqual(900);
    }, 20000);

    it("a request that's missing credentials (400) never claims a queue slot", async () => {
      const app = buildApp();
      for (let i = 0; i < 10; i++) {
        await request(app).post("/api/auth/login").send({ username: "Sphurana_dev" }); // missing password -> 400
      }
      const started = Date.now();
      const res = await request(app).post("/api/auth/login").send({ username: "Sphurana_dev", password: "correct-horse" });
      expect(res.status).toBe(200);
      expect(Date.now() - started).toBeLessThan(1000); // no waiting: those 400s bought no penalty
    });

    it("a successful login resets the failure count", async () => {
      const app = buildApp();
      for (let i = 0; i < 3; i++) {
        await request(app).post("/api/auth/login").send({ username: "Sphurana_dev", password: "wrong" });
      }
      const success = await request(app).post("/api/auth/login").send({ username: "Sphurana_dev", password: "correct-horse" });
      expect(success.status).toBe(200);

      // 3 more failures after the reset should again be within the free
      // budget and evaluated instantly — proving the count actually restarted
      // at 0, not merely paused at 3.
      const started = Date.now();
      for (let i = 0; i < 3; i++) {
        const res = await request(app).post("/api/auth/login").send({ username: "Sphurana_dev", password: "wrong" });
        expect(res.status).toBe(401);
      }
      expect(Date.now() - started).toBeLessThan(1000);
    });

    // Regression test for a real bug: under `npm run dev`, every browser on
    // the LAN reaches Express through the same Vite proxy connection. Without
    // `trust proxy` configured to read X-Forwarded-For (see vite.config.js's
    // `xfwd: true` and server/index.js's `app.set("trust proxy", "loopback")`),
    // every client looked identical to req.ip — one person's failed logins
    // throttled the entire team, since there's only one shared account.
    it("keys the throttle on X-Forwarded-For — another client's failures cost a different client nothing at all", async () => {
      const app = buildApp();
      for (let i = 0; i < 4; i++) {
        const res = await request(app)
          .post("/api/auth/login")
          .set("X-Forwarded-For", "10.0.0.50")
          .send({ username: "Sphurana_dev", password: "wrong" });
        expect(res.status).toBe(401);
      }

      const started = Date.now();
      const innocentClient = await request(app)
        .post("/api/auth/login")
        .set("X-Forwarded-For", "10.0.0.51")
        .send({ username: "Sphurana_dev", password: "correct-horse" });
      expect(innocentClient.status).toBe(200);
      // Not merely "eventually allowed" — a different IP isn't queued at all.
      expect(Date.now() - started).toBeLessThan(1000);
    });

    it("falls back to the raw connection address when no X-Forwarded-For is present, and still evaluates a correct password", async () => {
      const app = buildApp();
      for (let i = 0; i < 4; i++) {
        await request(app).post("/api/auth/login").send({ username: "Sphurana_dev", password: "wrong" });
      }
      const res = await request(app).post("/api/auth/login").send({ username: "Sphurana_dev", password: "correct-horse" });
      expect(res.status).toBe(200);
    }, 20000);
  });

  // Regression coverage for a real, reproduced bug: one shared credential
  // could create unlimited concurrent sessions (120 logins -> 120 live
  // sessions), which is what turned the per-session connection cap into no
  // cap at all and grew MemoryStore without bound.
  describe("concurrent session cap", () => {
    it("keeps accepting logins past the cap — it evicts the stalest session instead of refusing the newest", async () => {
      const app = buildApp();
      for (let i = 0; i < MAX_CONCURRENT_SESSIONS + 5; i++) {
        const res = await request(app).post("/api/auth/login").send({ username: "Sphurana_dev", password: "correct-horse" });
        expect(res.status).toBe(200);
      }
      expect(activeSessionCount()).toBe(MAX_CONCURRENT_SESSIONS);
    });

    it("tears the evicted session's database connections down, not just its bookkeeping", async () => {
      const app = buildApp();
      for (let i = 0; i < MAX_CONCURRENT_SESSIONS + 1; i++) {
        await request(app).post("/api/auth/login").send({ username: "Sphurana_dev", password: "correct-horse" });
      }
      // The eviction has to release the evicted session's pools — leaving them
      // open is exactly the leak the cap exists to prevent.
      expect(mockCloseAllConnections).toHaveBeenCalled();
    });

    it("stops an evicted session's log stream before closing its pools (a checked-out client would hang pool.end())", async () => {
      mockGetLogStream.mockReturnValue({ status: "active", client: {} });
      const app = buildApp();
      for (let i = 0; i < MAX_CONCURRENT_SESSIONS + 1; i++) {
        await request(app).post("/api/auth/login").send({ username: "Sphurana_dev", password: "correct-horse" });
      }
      expect(mockStopInternal).toHaveBeenCalled();
      const stopOrder = mockStopInternal.mock.invocationCallOrder[0];
      const closeOrder = mockCloseAllConnections.mock.invocationCallOrder[0];
      expect(stopOrder).toBeLessThan(closeOrder);
    });

    it("an evicted session's cookie stops working, while the newest session's still does", async () => {
      const app = buildApp();
      const agents = [];
      for (let i = 0; i < MAX_CONCURRENT_SESSIONS + 1; i++) {
        const agent = request.agent(app);
        await agent.post("/api/auth/login").send({ username: "Sphurana_dev", password: "correct-horse" });
        agents.push(agent);
      }
      const oldest = await agents[0].get("/api/auth/me");
      const newest = await agents.at(-1).get("/api/auth/me");
      expect(oldest.body.authenticated).toBe(false);
      expect(newest.body.authenticated).toBe(true);
    });
  });
});
