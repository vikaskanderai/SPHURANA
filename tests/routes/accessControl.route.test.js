import { describe, it, expect, beforeEach, afterEach } from "vitest";
import express from "express";
import session from "express-session";
import request from "supertest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sphurana-acl-route-"));
const CONFIG_PATH = path.join(dir, "access.json");
process.env.SPHURANA_ACCESS_CONFIG = CONFIG_PATH;
process.env.SPHURANA_DEV_PASSWORD = "dev-secret";
process.env.SPHURANA_APP_PASSWORD = "app-secret";

const { authRouter, requireScreen, requireDeveloper } = await import("../../server/routes/auth.js");
const { accessControlRouter } = await import("../../server/routes/accessControl.js");
const { setAppScreens, _resetForTests } = await import("../../server/screenAccess.js");

// Mirrors how server/index.js wires the real thing: feature routers behind a
// screen gate, the access-control router behind a developer gate.
function buildApp() {
  const app = express();
  app.use(express.json());
  app.use(session({ secret: "test", resave: false, saveUninitialized: false }));
  app.use("/api/auth", authRouter);
  app.use("/api/access", requireDeveloper, accessControlRouter);
  for (const screen of ["activity", "querylog", "scriptgen", "diff"]) {
    app.get(`/api/feature/${screen}`, requireScreen(screen), (req, res) => res.json({ ok: screen }));
  }
  return app;
}

async function signedInAs(app, username, password) {
  const agent = request.agent(app);
  const res = await agent.post("/api/auth/login").send({ username, password });
  expect(res.status).toBe(200);
  return agent;
}

const asDeveloper = (app) => signedInAs(app, "Sphurana_dev", "dev-secret");
const asAppEngineer = (app) => signedInAs(app, "Sphurana_app", "app-secret");

describe("screen access enforcement", () => {
  beforeEach(() => {
    fs.rmSync(CONFIG_PATH, { force: true });
    _resetForTests();
  });

  afterEach(() => {
    fs.rmSync(CONFIG_PATH, { force: true });
    _resetForTests();
  });

  it("the developer reaches every feature route", async () => {
    const app = buildApp();
    const dev = await asDeveloper(app);
    for (const screen of ["activity", "querylog", "scriptgen", "diff"]) {
      expect((await dev.get(`/api/feature/${screen}`)).status).toBe(200);
    }
  });

  // The whole point: hiding a sidebar button stops nobody from calling the
  // API directly, so the gate has to be on the route.
  it("the application engineer is refused every feature route until something is configured", async () => {
    const app = buildApp();
    const appEng = await asAppEngineer(app);
    for (const screen of ["activity", "querylog", "scriptgen", "diff"]) {
      const res = await appEng.get(`/api/feature/${screen}`);
      expect(res.status).toBe(403);
      expect(res.body.error).toMatch(/access to this screen/i);
    }
  });

  it("grants exactly the configured screens, and nothing adjacent to them", async () => {
    setAppScreens(["activity", "diff"]);
    const app = buildApp();
    const appEng = await asAppEngineer(app);

    expect((await appEng.get("/api/feature/activity")).status).toBe(200);
    expect((await appEng.get("/api/feature/diff")).status).toBe(200);
    expect((await appEng.get("/api/feature/scriptgen")).status).toBe(403);
    // Activity Monitor and Query Log are separate grants — starting the query
    // log rewrites instance-wide logging settings, which "let them watch
    // sessions" should not silently include.
    expect((await appEng.get("/api/feature/querylog")).status).toBe(403);
  });

  it("a revoked screen is refused immediately, without the engineer signing out and back in", async () => {
    setAppScreens(["scriptgen"]);
    const app = buildApp();
    const appEng = await asAppEngineer(app);
    expect((await appEng.get("/api/feature/scriptgen")).status).toBe(200);

    setAppScreens([]); // developer revokes it mid-session

    expect((await appEng.get("/api/feature/scriptgen")).status).toBe(403);
  });

  it("an unauthenticated caller gets 401 from a gated route, not 403", async () => {
    const app = buildApp();
    const res = await request(app).get("/api/feature/activity");
    expect(res.status).toBe(401);
  });

  describe("the access configuration is itself developer-only", () => {
    it("the application engineer cannot read it", async () => {
      const app = buildApp();
      const appEng = await asAppEngineer(app);
      const res = await appEng.get("/api/access");
      expect(res.status).toBe(403);
      expect(res.body.error).toMatch(/only the developer/i);
    });

    it("the application engineer cannot grant themselves screens", async () => {
      const app = buildApp();
      const appEng = await asAppEngineer(app);
      const res = await appEng.put("/api/access").send({ appScreens: ["activity", "querylog", "scriptgen", "diff"] });
      expect(res.status).toBe(403);
      // ...and nothing was written.
      _resetForTests();
      expect((await (await asDeveloper(app)).get("/api/access")).body.appScreens).toEqual([]);
    });

    it("an unauthenticated caller cannot read or write it", async () => {
      const app = buildApp();
      expect((await request(app).get("/api/access")).status).toBe(401);
      expect((await request(app).put("/api/access").send({ appScreens: [] })).status).toBe(401);
    });
  });

  describe("developer editing the configuration", () => {
    it("returns the screen catalog alongside the current selection", async () => {
      const app = buildApp();
      const res = await (await asDeveloper(app)).get("/api/access");
      expect(res.status).toBe(200);
      expect(res.body.screens.map(s => s.id)).toEqual(["activity", "querylog", "scriptgen", "diff"]);
      expect(res.body.appScreens).toEqual([]);
      // The catalog carries labels/descriptions so the form can't drift from
      // what the server actually gates on.
      expect(res.body.screens[0]).toMatchObject({ label: expect.any(String), description: expect.any(String) });
    });

    it("saves a selection and it immediately governs the engineer's access", async () => {
      const app = buildApp();
      const dev = await asDeveloper(app);
      const saved = await dev.put("/api/access").send({ appScreens: ["querylog"] });
      expect(saved.status).toBe(200);
      expect(saved.body.appScreens).toEqual(["querylog"]);

      const appEng = await asAppEngineer(app);
      expect((await appEng.get("/api/feature/querylog")).status).toBe(200);
      expect((await appEng.get("/api/feature/activity")).status).toBe(403);
    });

    it("echoes what was actually stored when unknown ids were sent", async () => {
      const app = buildApp();
      const res = await (await asDeveloper(app)).put("/api/access").send({ appScreens: ["activity", "not-a-screen"] });
      expect(res.body.appScreens).toEqual(["activity"]);
    });

    it("rejects a non-array payload with 400", async () => {
      const app = buildApp();
      const dev = await asDeveloper(app);
      for (const bad of ["activity", { activity: true }, 42, null]) {
        const res = await dev.put("/api/access").send({ appScreens: bad });
        expect(res.status).toBe(400);
      }
    });

    it("the developer's own access can't be reduced by any configuration", async () => {
      const app = buildApp();
      const dev = await asDeveloper(app);
      await dev.put("/api/access").send({ appScreens: [] });
      // Still everything, including the screen that edits the config.
      for (const screen of ["activity", "querylog", "scriptgen", "diff"]) {
        expect((await dev.get(`/api/feature/${screen}`)).status).toBe(200);
      }
      expect((await dev.get("/api/access")).status).toBe(200);
    });
  });

  describe("/auth/me tells the browser what to render", () => {
    it("reports the developer as such, with every screen", async () => {
      const app = buildApp();
      const res = await (await asDeveloper(app)).get("/api/auth/me");
      expect(res.body).toMatchObject({
        authenticated: true, user: "Sphurana_dev", role: "developer", isDeveloper: true,
      });
      expect(res.body.screens).toEqual(["activity", "querylog", "scriptgen", "diff"]);
    });

    it("reports the engineer's granted screens, and reflects a change without re-login", async () => {
      setAppScreens(["diff"]);
      const app = buildApp();
      const appEng = await asAppEngineer(app);
      expect((await appEng.get("/api/auth/me")).body).toMatchObject({
        user: "Sphurana_app", role: "appEngineer", isDeveloper: false, screens: ["diff"],
      });

      setAppScreens(["activity", "scriptgen"]);
      expect((await appEng.get("/api/auth/me")).body.screens).toEqual(["activity", "scriptgen"]);
    });
  });
});
