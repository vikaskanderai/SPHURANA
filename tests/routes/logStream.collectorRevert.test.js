import { describe, it, expect, vi, beforeEach } from "vitest";
import express from "express";
import request from "supertest";

// Every ALTER SYSTEM SET the route performs, in order, as [param, value].
let systemSets = [];
let fakePg;

function makeClient() {
  return {
    query: vi.fn(async (sql, params) => {
      if (sql.includes("is_superuser")) return { rows: [{ is_superuser: true }] };
      if (sql.includes("pg_control_system()")) return { rows: [{ system_identifier: "sysid-collector-test" }] };
      if (sql.includes("current_setting('log_min_duration_statement')")) {
        return { rows: [{ ...fakePg }] };
      }
      if (sql.includes("pg_backend_pid()")) return { rows: [{ pid: 4242 }] };
      if (sql.includes("format('ALTER SYSTEM SET")) {
        systemSets.push([params[0], params[1]]);
        return { rows: [{ sql: "-- applied" }] };
      }
      if (sql.includes("pg_current_logfile")) return { rows: [{ filename: "pg.log", size: "0" }] };
      return { rows: [] };
    }),
    release: vi.fn(),
  };
}

vi.mock("../../server/connectionStore.js", () => ({
  getConnection: () => ({ pool: { connect: async () => makeClient() } }),
}));

const { logStreamRouter } = await import("../../server/routes/logStream.js");
const { _resetForTests: resetTargets } = await import("../../server/logStreamTargets.js");
const { clearLogStream } = await import("../../server/logStreamStore.js");

function buildApp(sessionId) {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => { req.sessionID = sessionId; next(); });
  app.use("/api/logstream", logStreamRouter);
  return app;
}

const setsFor = (param) => systemSets.filter(([p]) => p === param).map(([, v]) => v);

// Regression coverage for a real bug: when logging_collector is off, /start
// runs ALTER SYSTEM SET logging_collector = 'on' — but stopInternal only ever
// put log_min_duration_statement and log_line_prefix back. logging_collector
// is a postmaster-context GUC, so that write lands in postgresql.auto.conf
// and stays there after every session has stopped, silently changing the
// server's configuration for its next restart.
describe("POST /api/logstream/stop — reverts logging_collector too", () => {
  beforeEach(() => {
    systemSets = [];
    resetTargets();
    fakePg = {
      log_min_duration_statement: "250",
      log_line_prefix: "%m [%p] ",
      logging_collector: "off",
      postmaster_start: "2026-01-01T00:00:00Z",
    };
  });

  it("puts logging_collector back to 'off' when Sphurana was the one that turned it on", async () => {
    const app = buildApp("collector-session-1");

    const started = await request(app).post("/api/logstream/start");
    expect(started.status).toBe(200);
    expect(started.body).toMatchObject({ needsRestart: true });
    expect(setsFor("logging_collector")).toEqual(["on"]);

    const stopped = await request(app).post("/api/logstream/stop");
    expect(stopped.status).toBe(200);
    // Turned on at start, put back at stop — not left behind in
    // postgresql.auto.conf.
    expect(setsFor("logging_collector")).toEqual(["on", "off"]);
  });

  it("restores the other two settings alongside it, in the same teardown", async () => {
    const app = buildApp("collector-session-2");
    await request(app).post("/api/logstream/start");
    await request(app).post("/api/logstream/stop");

    expect(setsFor("log_min_duration_statement")).toEqual(["0", "250"]);
    expect(setsFor("log_line_prefix").at(-1)).toBe("%m [%p] ");
  });

  it("does NOT touch logging_collector when it was already on — nothing to put back", async () => {
    fakePg.logging_collector = "on";
    const app = buildApp("collector-session-3");

    const started = await request(app).post("/api/logstream/start");
    expect(started.body).toMatchObject({ needsRestart: false });
    await request(app).post("/api/logstream/stop");

    expect(setsFor("logging_collector")).toEqual([]);
    clearLogStream("collector-session-3");
  });

  it("only reverts once the LAST session using the target stops, not the first", async () => {
    const appA = buildApp("collector-a");
    const appB = buildApp("collector-b");
    await request(appA).post("/api/logstream/start");
    await request(appB).post("/api/logstream/start");
    // Only the first session applies the change at all.
    expect(setsFor("logging_collector")).toEqual(["on"]);

    await request(appA).post("/api/logstream/stop");
    expect(setsFor("logging_collector")).toEqual(["on"]); // B is still streaming

    await request(appB).post("/api/logstream/stop");
    expect(setsFor("logging_collector")).toEqual(["on", "off"]);
  });
});
