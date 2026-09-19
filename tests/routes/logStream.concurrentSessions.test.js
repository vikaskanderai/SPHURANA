import { describe, it, expect, vi, beforeEach } from "vitest";
import express from "express";
import request from "supertest";

// Two Sphurana sessions (two different logged-in browsers/users) can each
// independently point their own "primary" connection at the SAME physical
// Postgres server. logStreamStore.js correctly keeps their two stream
// *objects* completely separate (keyed by sessionId) — but log_min_duration_
// statement / log_line_prefix / logging_collector are Postgres GUCs set via
// ALTER SYSTEM, which are instance-wide, not per-connection. This file
// simulates that ONE shared server explicitly, instead of mocking each
// session's pool independently (which would hide the exact bug this checks
// for, since two independent fakes could never clobber each other).
//
// logStreamTargets.js (server/logStreamTargets.js) fixes this with a
// reference count per target server: only the session that actually claims
// an idle target records the real baseline, and the shared settings are
// only restored once every session using that target has released it.
// Targets are identified by the cluster's own pg_control_system() system
// identifier, not the host:port string a session typed in — so two sessions
// reaching the same physical server by different spellings (hostname vs.
// IP, say) still correctly share one target.
const fakePg = {
  log_min_duration_statement: "250", // the site's real, pre-existing setting
  log_line_prefix: "%m [%p] custom-prefix ", // a custom prefix, not Sphurana's
  logging_collector: "on",
  postmaster_start: "2026-01-01T00:00:00Z",
  // A stable per-cluster identity, independent of which host:port string a
  // session happened to connect with — exactly what pg_control_system()
  // provides in real Postgres. Kept as a string, matching how a real bigint
  // system_identifier comes back.
  system_identifier: "7123456789012345678",
};
let nextPid = 9000;

function makeSessionClient() {
  const pid = nextPid++;
  const client = {
    query: vi.fn(async (sql, params) => {
      if (sql.includes("is_superuser")) return { rows: [{ is_superuser: true }] };
      if (sql.includes("pg_control_system()")) return { rows: [{ system_identifier: fakePg.system_identifier }] };
      if (sql.includes("current_setting('log_min_duration_statement')")) {
        return { rows: [{
          log_min_duration_statement: fakePg.log_min_duration_statement,
          log_line_prefix: fakePg.log_line_prefix,
          logging_collector: fakePg.logging_collector,
          postmaster_start: fakePg.postmaster_start,
        }] };
      }
      if (sql.includes("pg_backend_pid()")) return { rows: [{ pid }] };
      if (sql.includes("format('ALTER SYSTEM SET")) {
        const [param, value] = params;
        return { rows: [{ sql: `__SET__ ${param} __TO__ ${value}` }] };
      }
      const setMatch = sql.match(/__SET__ (.+?) __TO__ (.+)$/);
      if (setMatch) {
        // Real Postgres: log_min_duration_statement/log_line_prefix take
        // effect on the next pg_reload_conf(); logging_collector is a
        // postmaster-context GUC that ALTER SYSTEM can *write* but
        // current_setting() won't reflect until an actual server restart —
        // that's the whole reason the pending_restart flow exists. Model
        // that distinction rather than applying every SET immediately.
        if (setMatch[1] !== "logging_collector") fakePg[setMatch[1]] = setMatch[2];
        return { rows: [] };
      }
      if (sql.includes("pg_reload_conf")) return { rows: [{}] };
      if (sql.includes("pg_current_logfile") && sql.includes("pg_stat_file")) {
        return { rows: [{ filename: "pg.log", size: "0" }] };
      }
      return { rows: [] };
    }),
    release: vi.fn(),
  };
  return client;
}

// Each session gets its OWN pool object (mirroring connectionStore.js's real
// per-session pools), but every pool.connect() checks out a client that reads
// from and writes to the one shared `fakePg` object above — modeling the one
// real target server both users are pointed at.
function fakePoolFor() {
  return { connect: vi.fn(async () => makeSessionClient()) };
}

// Both sessions' "primary" connections point at the same host:port — the
// same real server — even though each has its own pool/credentials object,
// exactly like two different logged-in users both connecting to the one
// shared Postgres instance this test is modeling.
const SHARED_TARGET = { host: "10.0.0.50", port: 5432 };

const sessions = {};
vi.mock("../../server/connectionStore.js", () => ({
  getConnection: (sessionId) => sessions[sessionId],
}));

const { logStreamRouter } = await import("../../server/routes/logStream.js");
const { clearLogStream } = await import("../../server/logStreamStore.js");
const { _resetForTests: resetTargets } = await import("../../server/logStreamTargets.js");

function buildApp() {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    req.sessionID = req.headers["x-fake-session"];
    next();
  });
  app.use("/api/logstream", logStreamRouter);
  return app;
}

describe("two concurrent Sphurana sessions streaming the same target Postgres server", () => {
  beforeEach(() => {
    fakePg.log_min_duration_statement = "250";
    fakePg.log_line_prefix = "%m [%p] custom-prefix ";
    fakePg.logging_collector = "on";
    fakePg.system_identifier = "7123456789012345678";
    sessions["session-A"] = { pool: fakePoolFor(), meta: { ...SHARED_TARGET } };
    sessions["session-B"] = { pool: fakePoolFor(), meta: { ...SHARED_TARGET } };
    clearLogStream("session-A");
    clearLogStream("session-B");
    resetTargets();
  });

  it("FIXED: A stopping while B is still active does NOT revert the shared config out from under B", async () => {
    const app = buildApp();

    const startA = await request(app).post("/api/logstream/start").set("x-fake-session", "session-A");
    expect(startA.body.status).toBe("active");
    expect(fakePg.log_min_duration_statement).toBe("0"); // Sphurana's target
    expect(fakePg.log_line_prefix).not.toBe("%m [%p] custom-prefix ");

    const startB = await request(app).post("/api/logstream/start").set("x-fake-session", "session-B");
    expect(startB.body.status).toBe("active");

    // A stops first. Before the fix, A would restore its own (true) baseline
    // straight over the top of B's still-active stream. Now, releaseTarget()
    // reports A is NOT the last session using this target, so the shared
    // config is left completely untouched.
    const stopA = await request(app).post("/api/logstream/stop").set("x-fake-session", "session-A");
    expect(stopA.body.ok).toBe(true);

    expect(fakePg.log_min_duration_statement).toBe("0"); // still Sphurana's target — untouched
    expect(fakePg.log_line_prefix).not.toBe("%m [%p] custom-prefix ");

    const statusB = await request(app).get("/api/logstream/status").set("x-fake-session", "session-B");
    expect(statusB.body.status).toBe("active"); // B genuinely still works

    // A's own session state is still torn down correctly, even though the
    // shared settings weren't touched.
    const statusA = await request(app).get("/api/logstream/status").set("x-fake-session", "session-A");
    expect(statusA.body.status).toBe("idle");
  });

  it("FIXED: once the LAST session (B) also stops, the true original baseline is finally restored", async () => {
    const app = buildApp();
    await request(app).post("/api/logstream/start").set("x-fake-session", "session-A");
    await request(app).post("/api/logstream/start").set("x-fake-session", "session-B");
    await request(app).post("/api/logstream/stop").set("x-fake-session", "session-A");

    // Still active for B, still untouched.
    expect(fakePg.log_min_duration_statement).toBe("0");

    // B, the last session using this target, stops.
    const stopB = await request(app).post("/api/logstream/stop").set("x-fake-session", "session-B");
    expect(stopB.body.ok).toBe(true);

    // NOW the true site baseline (captured back when A was first to start)
    // is finally restored.
    expect(fakePg.log_min_duration_statement).toBe("250");
    expect(fakePg.log_line_prefix).toBe("%m [%p] custom-prefix ");
  });

  it("a session joining an already-active target does not re-issue ALTER SYSTEM (no redundant writes, no clobbering the recorded baseline)", async () => {
    const app = buildApp();
    await request(app).post("/api/logstream/start").set("x-fake-session", "session-A");

    const startB = await request(app).post("/api/logstream/start").set("x-fake-session", "session-B");
    expect(startB.body.status).toBe("active");

    // B's own dedicated client never issued an ALTER SYSTEM call — the
    // format('ALTER SYSTEM SET ...') lookup is the tell-tale first half of
    // alterSystemSet(), so its absence means the second half never ran either.
    const bClient = await sessions["session-B"].pool.connect.mock.results[0].value;
    const calledSql = bClient.query.mock.calls.map(c => c[0]).join("\n");
    expect(calledSql).not.toContain("format('ALTER SYSTEM SET");
  });

  it("joining while the FIRST session is still mid pending_restart also joins rather than double-claiming", async () => {
    fakePg.logging_collector = "off"; // forces the pending_restart path for whoever starts first
    const app = buildApp();

    const startA = await request(app).post("/api/logstream/start").set("x-fake-session", "session-A");
    expect(startA.body.status).toBe("pending_restart");

    const startB = await request(app).post("/api/logstream/start").set("x-fake-session", "session-B");
    // B independently reads the same (still "off") logging_collector, so B
    // correctly reports pending_restart too — this is unrelated to the
    // shared-target claim, which only governs who owns the eventual restore.
    expect(startB.body.status).toBe("pending_restart");

    // Both stopping should still, in aggregate, only restore once — not
    // throw or double-apply because one or both never left pending_restart.
    await request(app).post("/api/logstream/stop").set("x-fake-session", "session-A");
    expect(fakePg.log_min_duration_statement).toBe("0"); // A wasn't last — untouched
    const stopB = await request(app).post("/api/logstream/stop").set("x-fake-session", "session-B");
    expect(stopB.status).toBe(200);
    expect(fakePg.log_min_duration_statement).toBe("250"); // B was last — restored
  });

  it("recognizes the same physical server even when reached via a different host string (the whole point of keying on pg_control_system() instead of host:port)", async () => {
    // A connects via a hostname, B via an IP — a real, common office-network
    // scenario. Both point at the same fakePg, i.e. the same real cluster,
    // and pg_control_system() reports the same system_identifier for both,
    // exactly as it would in reality regardless of how each was reached.
    sessions["session-A"].meta = { host: "db-staging.internal", port: 5432 };
    sessions["session-B"].meta = { host: "10.0.0.50", port: 5432 };

    const app = buildApp();
    await request(app).post("/api/logstream/start").set("x-fake-session", "session-A");
    expect(fakePg.log_min_duration_statement).toBe("0");

    // If this were still keyed on host:port, B would see this as a
    // different, idle target — claim it as "first," and record ITS OWN
    // (already-Sphurana) reading as a bogus "baseline." Instead, both
    // resolve to the one real system_identifier, so B correctly joins.
    const startB = await request(app).post("/api/logstream/start").set("x-fake-session", "session-B");
    expect(startB.body.status).toBe("active");

    await request(app).post("/api/logstream/stop").set("x-fake-session", "session-A");
    // A wasn't last (B is on the same real target) — untouched.
    expect(fakePg.log_min_duration_statement).toBe("0");

    await request(app).post("/api/logstream/stop").set("x-fake-session", "session-B");
    // B was genuinely last — the true baseline is restored.
    expect(fakePg.log_min_duration_statement).toBe("250");
  });
});
