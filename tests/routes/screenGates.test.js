import { describe, it, expect, vi, beforeEach } from "vitest";
import express from "express";

const { requireAnyScreen, requireScreen } = await import("../../server/routes/auth.js");
const { setAppScreens, _resetForTests } = await import("../../server/screenAccess.js");

import request from "supertest";

// Mounts the gate under test with a session the middleware will see, so this
// exercises the real gate rather than a stand-in for it.
function buildApp(gate, session) {
  const app = express();
  app.use((req, _res, next) => { req.session = session; next(); });
  app.use("/guarded", gate, (_req, res) => res.json({ reached: true }));
  return app;
}

const dev = { user: "Sphurana_dev", role: "developer" };
const app = { user: "Sphurana_app", role: "appEngineer" };

// Regression coverage for a real, reproduced access-control hole. The shared
// prerequisites of every screen — connecting to a database, and the network
// scan that finds one — can't be gated on a *specific* screen, since they're
// needed whichever screen an account was granted. That was implemented as no
// gate at all, which meant an Application Engineer granted NOTHING could
// still sweep the LAN for Postgres servers and enumerate every database on
// whatever it connected to. Verified live against the running server before
// the fix: /activity correctly returned 403 while /network/scan, /db/connect
// and /db/databases all returned 200.
describe("requireAnyScreen", () => {
  beforeEach(() => _resetForTests());

  it("refuses an account granted no screens at all", async () => {
    setAppScreens([]);
    const res = await request(buildApp(requireAnyScreen, app)).get("/guarded");
    expect(res.status).toBe(403);
    expect(res.body.error).toMatch(/hasn't been granted access to any screens/i);
  });

  it("allows an account granted a single screen — the prerequisite is real for them", async () => {
    setAppScreens(["activity"]);
    const res = await request(buildApp(requireAnyScreen, app)).get("/guarded");
    expect(res.status).toBe(200);
  });

  it("allows the developer regardless of what the app engineer was granted", async () => {
    setAppScreens([]);
    const res = await request(buildApp(requireAnyScreen, dev)).get("/guarded");
    expect(res.status).toBe(200);
  });

  it("refuses an unauthenticated request with 401, not 403", async () => {
    setAppScreens(["activity"]);
    const res = await request(buildApp(requireAnyScreen, {})).get("/guarded");
    expect(res.status).toBe(401);
  });

  it("tracks the configuration as it changes, rather than a value read at startup", async () => {
    setAppScreens(["activity"]);
    expect((await request(buildApp(requireAnyScreen, app)).get("/guarded")).status).toBe(200);

    setAppScreens([]); // developer revokes everything
    expect((await request(buildApp(requireAnyScreen, app)).get("/guarded")).status).toBe(403);
  });
});

describe("requireScreen still gates individual screens independently", () => {
  beforeEach(() => _resetForTests());

  it("allows a granted screen and refuses a different one", async () => {
    setAppScreens(["activity"]);
    expect((await request(buildApp(requireScreen("activity"), app)).get("/guarded")).status).toBe(200);
    expect((await request(buildApp(requireScreen("querylog"), app)).get("/guarded")).status).toBe(403);
  });

  it("having *some* screen is not enough for a screen that wasn't granted", async () => {
    // The distinction that makes requireAnyScreen safe to use for shared
    // prerequisites: it's deliberately weaker than requireScreen, so it must
    // never be mistaken for it on a feature route.
    setAppScreens(["diff"]);
    expect((await request(buildApp(requireAnyScreen, app)).get("/guarded")).status).toBe(200);
    expect((await request(buildApp(requireScreen("scriptgen"), app)).get("/guarded")).status).toBe(403);
  });
});
