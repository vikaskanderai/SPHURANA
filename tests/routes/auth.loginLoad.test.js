import { describe, it, expect, vi, beforeEach } from "vitest";
import express from "express";
import session from "express-session";
import request from "supertest";

// Every existing queue test (tests/loginLockout.test.js, and the "queued,
// never refuses" block in tests/routes/auth.test.js) drives the throttle
// sequentially: reserve a slot, advance fake time, reserve the next. That
// proves the algorithm is correct, but it can't catch anything that only
// shows up when requests genuinely overlap in real time against the live
// Express route — which is the actual shape of a flood. This fires real,
// simultaneous requests (Promise.all, no await between them, real timers)
// at the mounted authRouter itself.
vi.mock("../../server/connectionStore.js", () => ({ closeAllConnections: vi.fn().mockResolvedValue(undefined) }));
vi.mock("../../server/logStreamStore.js", () => ({ getLogStream: vi.fn().mockReturnValue(null) }));
vi.mock("../../server/routes/logStream.js", () => ({ stopInternal: vi.fn().mockResolvedValue(undefined) }));

const { authRouter } = await import("../../server/routes/auth.js");
const { _resetForTests: resetLockout } = await import("../../server/loginLockout.js");
const { _resetForTests: resetSessions } = await import("../../server/activeSessions.js");

function buildApp() {
  const app = express();
  app.set("trust proxy", "loopback");
  app.use(express.json());
  app.use(session({ secret: "test-secret", resave: false, saveUninitialized: false }));
  app.use("/api/auth", authRouter);
  return app;
}

describe("login queue under genuine concurrent load (real timers, real overlapping requests)", () => {
  beforeEach(() => {
    process.env.SPHURANA_DEV_PASSWORD = "correct-horse";
    process.env.SPHURANA_APP_PASSWORD = "app-secret";
    resetLockout();
    resetSessions();
  });

  it("a burst of simultaneous bad-password requests from one IP is still serialized, not evaluated together", async () => {
    const app = buildApp();
    const fire = (i) => request(app)
      .post("/api/auth/login")
      .set("X-Forwarded-For", "10.0.9.1")
      .send({ username: "Sphurana_dev", password: `wrong-${i}` });

    // 6 requests launched in the same tick, genuinely overlapping — not
    // awaited one at a time. The first 4 are free (no wait); the 5th and
    // 6th must each still be delayed, and delayed by *different, increasing*
    // amounts, exactly as if they'd arrived one at a time.
    const started = Date.now();
    const results = await Promise.all([0, 1, 2, 3, 4, 5].map(fire));
    const elapsed = Date.now() - started;

    for (const res of results) expect(res.status).toBe(401);
    // Free attempts (1-4) resolve fast; attempts 5 and 6 are spaced 1s and 2s
    // respectively behind the 4th, so the whole burst can't finish in under
    // ~1s even though every request was fired at once.
    expect(elapsed).toBeGreaterThanOrEqual(900);
  }, 15000);

  it("a correct-password request fired IN THE SAME BURST as several attackers' failures still succeeds — concurrency doesn't let it get lost, dropped, or evaluated against the wrong slot", async () => {
    const app = buildApp();
    const ip = "10.0.9.2";
    const badLogin = () => request(app)
      .post("/api/auth/login").set("X-Forwarded-For", ip)
      .send({ username: "Sphurana_dev", password: "wrong" });
    const goodLogin = () => request(app)
      .post("/api/auth/login").set("X-Forwarded-For", ip)
      .send({ username: "Sphurana_dev", password: "correct-horse" });

    // 5 bad attempts and 1 good one, all launched in the same batch. The
    // good one has no special priority — it should simply take its turn in
    // whatever slot ordering the concurrent dispatch actually produces, and
    // that turn must still eventually come and still succeed.
    const [r0, r1, r2, r3, r4, good] = await Promise.all([
      badLogin(), badLogin(), badLogin(), badLogin(), badLogin(), goodLogin(),
    ]);

    expect([r0, r1, r2, r3, r4].map(r => r.status)).toEqual([401, 401, 401, 401, 401]);
    expect(good.status).toBe(200);
    expect(good.body).toMatchObject({ ok: true, user: "Sphurana_dev" });
  }, 15000);

  it("two different (spoofed) IPs bursting concurrently do not interfere with each other's queues at all", async () => {
    const app = buildApp();
    const fireFrom = (ip, pw) => request(app)
      .post("/api/auth/login").set("X-Forwarded-For", ip)
      .send({ username: "Sphurana_dev", password: pw });

    // Both IPs flood at once. If the throttle's key derivation or slot
    // reservation accidentally shared state across keys under real
    // concurrent access, one IP's flood would slow the other's clean login.
    // The attacker burst is kicked off but NOT awaited before the victim's
    // request — both run truly concurrently against the same server — and
    // only the victim's own round trip is timed, since waiting on
    // Promise.all for both would measure the slower (attacker) side instead.
    const attackerBurst = Promise.all([1, 2, 3, 4, 5, 6].map(i => fireFrom("10.0.9.10", `wrong-${i}`)));

    const victimStarted = Date.now();
    const victimResult = await fireFrom("10.0.9.11", "correct-horse");
    const victimElapsed = Date.now() - victimStarted;

    expect(victimResult.status).toBe(200);
    // The victim's own IP never accumulated any failures, so it must not
    // have waited at all, regardless of how long the attacker's burst takes.
    expect(victimElapsed).toBeLessThan(500);

    const attackerResults = await attackerBurst;
    for (const res of attackerResults) expect(res.status).toBe(401);
  }, 15000);
});
