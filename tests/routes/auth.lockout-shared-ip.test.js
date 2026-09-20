import { describe, it, expect, vi, beforeEach } from "vitest";
import express from "express";
import session from "express-session";
import request from "supertest";

// Same dependency mocks auth.test.js uses — kept in this separate file so it
// doesn't collide with in-progress edits to auth.test.js.
vi.mock("../../server/connectionStore.js", () => ({ closeAllConnections: vi.fn().mockResolvedValue(undefined) }));
vi.mock("../../server/logStreamStore.js", () => ({ getLogStream: vi.fn().mockReturnValue(null) }));
vi.mock("../../server/routes/logStream.js", () => ({ stopInternal: vi.fn().mockResolvedValue(undefined) }));

const { authRouter } = await import("../../server/routes/auth.js");
const { _resetForTests: resetLockout } = await import("../../server/loginLockout.js");

// Mirrors server/index.js exactly. A prior version of this test built an app
// WITHOUT this line and used it to demonstrate a real bug (every LAN client
// collided into one lockout bucket via Vite's proxy). That's now fixed by
// this trust-proxy setting + vite.config.js's `xfwd: true` together, so this
// file now verifies the fix itself, against the same config production uses.
function buildApp() {
  const app = express();
  app.set("trust proxy", "loopback");
  app.use(express.json());
  app.use(session({ secret: "test-secret", resave: false, saveUninitialized: false }));
  app.use("/api/auth", authRouter);
  return app;
}

describe("login lockout keying — fix verification (was: shared IP behind the dev proxy)", () => {
  beforeEach(() => {
    process.env.SPHURANA_DEV_PASSWORD = "correct-horse";
    process.env.SPHURANA_APP_PASSWORD = "app-secret";
    resetLockout();
  });

  it("FIXED: two requests arriving via loopback (as Vite's proxy does) with different X-Forwarded-For values are now tracked as separate clients", async () => {
    const app = buildApp();

    // "Client A" fails 4 times — enough to use up the free-attempt budget
    // and start queueing its attempts (see server/loginLockout.js: not a
    // lockout, a per-IP queue that still evaluates every attempt).
    for (let i = 0; i < 4; i++) {
      await request(app).post("/api/auth/login")
        .set("X-Forwarded-For", "10.0.0.11")
        .send({ username: "Sphurana_dev", password: "wrong" });
    }

    // "Client B" — a different real LAN machine, correct credentials, has
    // never made a request before this one.
    const started = Date.now();
    const clientB = await request(app).post("/api/auth/login")
      .set("X-Forwarded-For", "10.0.0.22")
      .send({ username: "Sphurana_dev", password: "correct-horse" });

    // Before the fix this was 429 (locked out) — every request looked like
    // it came from the same place (Express ignored X-Forwarded-For with no
    // `trust proxy` set). With `trust proxy: "loopback"` + Vite's `xfwd`,
    // Express now honors the header for a request relayed from a trusted
    // (loopback) hop, so client B is judged on its own history: not just
    // allowed, but not even queued.
    expect(clientB.status).toBe(200);
    expect(Date.now() - started).toBeLessThan(1000);

    // Client A is still throttled under its own key — but throttled means
    // queued, not refused, so its correct password is still honored.
    const clientA = await request(app).post("/api/auth/login")
      .set("X-Forwarded-For", "10.0.0.11")
      .send({ username: "Sphurana_dev", password: "correct-horse" });
    expect(clientA.status).toBe(200);
  }, 20000);

  it("still throttles a client that provides no X-Forwarded-For at all, keyed on its own (loopback, in this test) address", async () => {
    const app = buildApp();
    for (let i = 0; i < 4; i++) {
      await request(app).post("/api/auth/login").send({ username: "Sphurana_dev", password: "wrong" });
    }
    const started = Date.now();
    const res = await request(app).post("/api/auth/login").send({ username: "Sphurana_dev", password: "correct-horse" });
    // Queued (it waited), but still evaluated and accepted.
    expect(res.status).toBe(200);
    expect(Date.now() - started).toBeGreaterThanOrEqual(900);
  }, 20000);
});

// `trust proxy` is scoped to "loopback" specifically (not `true`) so a
// client connecting directly to the API — not via Vite — can't simply set
// its own X-Forwarded-For to dodge the lockout. supertest's requests always
// arrive over loopback (same as Vite's proxy hop), so that anti-spoofing
// boundary genuinely can't be exercised from an in-process test — it would
// need a real non-loopback client connecting to a real listening socket.
// Noted here rather than faked with a trivial assertion.
