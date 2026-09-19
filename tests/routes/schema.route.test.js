import { describe, it, expect, vi, beforeEach } from "vitest";
import express from "express";
import request from "supertest";

const mockGetConnection = vi.fn();
vi.mock("../../server/connectionStore.js", () => ({
  getConnection: (...a) => mockGetConnection(...a),
}));

const mockGetPoolForDatabase = vi.fn();
vi.mock("../../server/schemaConnections.js", () => ({
  getPoolForDatabase: (...a) => mockGetPoolForDatabase(...a),
}));

const mockExecFile = vi.fn();
vi.mock("node:child_process", () => ({
  execFile: (file, args, options, callback) => mockExecFile(file, args, options, callback),
}));

const { schemaRouter } = await import("../../server/routes/schema.js");
const { InvalidConnectionParamsError } = await import("../../server/validateConnectionParams.js");

function buildApp() {
  const app = express();
  app.use(express.json());
  app.use("/api/schema", schemaRouter);
  return app;
}

const pgDumpStdout = (createStmt) => `--\n-- PostgreSQL database dump\n--\n\n${createStmt}\n`;

function setupConn(queryImpl) {
  const pool = {
    query: vi.fn(queryImpl),
    options: { host: "localhost", port: 5432, user: "u", password: "p" },
  };
  mockGetConnection.mockReturnValue({ meta: { database: "testdb" } });
  mockGetPoolForDatabase.mockResolvedValue(pool);
  return pool;
}

// Regression coverage for a real bug: the generated script uses CREATE ... IF
// NOT EXISTS for tables/indexes (safe to re-run), but DROP IF EXISTS + CREATE
// for views/functions/procedures/types (destructive on every re-run — loses
// GRANTs) with no indication in the output that these behave differently.
describe("POST /api/schema/ddl — destructive-object warnings", () => {
  beforeEach(() => {
    mockGetConnection.mockReset();
    mockGetPoolForDatabase.mockReset();
    mockExecFile.mockReset();
    mockExecFile.mockImplementation((file, args, options, callback) => {
      callback(null, { stdout: pgDumpStdout("CREATE VIEW public.v1 AS SELECT 1;"), stderr: "" });
    });
  });

  it("marks a view as destructive and prefixes its DDL with a warning comment", async () => {
    setupConn(() => Promise.resolve({ rows: [] }));
    const res = await request(buildApp())
      .post("/api/schema/ddl")
      .send({ db: "testdb", objects: [{ schema: "public", name: "v1", type: "view" }] });
    expect(res.status).toBe(200);
    expect(res.body.destructive).toEqual([{ schema: "public", name: "v1", type: "view" }]);
    expect(res.body.sql).toContain("DESTRUCTIVE");
    expect(res.body.sql).toMatch(/DROP VIEW IF EXISTS/);
  });

  it("does NOT mark a table as destructive and includes no warning comment for it", async () => {
    mockExecFile.mockImplementation((file, args, options, callback) => {
      callback(null, { stdout: pgDumpStdout("CREATE TABLE public.t1 (id int);"), stderr: "" });
    });
    setupConn(() => Promise.resolve({ rows: [] }));
    const res = await request(buildApp())
      .post("/api/schema/ddl")
      .send({ db: "testdb", objects: [{ schema: "public", name: "t1", type: "table" }] });
    expect(res.status).toBe(200);
    expect(res.body.destructive).toEqual([]);
    expect(res.body.sql).not.toContain("DESTRUCTIVE");
    expect(res.body.sql).toContain("CREATE TABLE IF NOT EXISTS");
  });

  it("does NOT mark an index as destructive", async () => {
    setupConn((sql) => {
      if (sql.includes("pg_indexes")) {
        return Promise.resolve({ rows: [{ indexdef: "CREATE INDEX idx1 ON public.t1 (id)" }] });
      }
      return Promise.resolve({ rows: [] });
    });
    const res = await request(buildApp())
      .post("/api/schema/ddl")
      .send({ db: "testdb", objects: [{ schema: "public", name: "idx1", type: "index" }] });
    expect(res.status).toBe(200);
    expect(res.body.destructive).toEqual([]);
    expect(res.body.sql).not.toContain("DESTRUCTIVE");
    expect(res.body.sql).toContain("IF NOT EXISTS");
  });

  it("marks a function as destructive with a DROP ROUTINE warning", async () => {
    setupConn((sql) => {
      if (sql.includes("pg_get_functiondef")) {
        return Promise.resolve({
          rows: [{ def: "CREATE FUNCTION public.f1() RETURNS int AS $$ SELECT 1 $$ LANGUAGE sql", signature: "public.f1()" }],
        });
      }
      return Promise.resolve({ rows: [] });
    });
    const res = await request(buildApp())
      .post("/api/schema/ddl")
      .send({ db: "testdb", objects: [{ schema: "public", name: "f1", type: "function" }] });
    expect(res.status).toBe(200);
    expect(res.body.destructive).toEqual([{ schema: "public", name: "f1", type: "function" }]);
    expect(res.body.sql).toContain("DESTRUCTIVE");
    expect(res.body.sql).toMatch(/DROP ROUTINE IF EXISTS/);
  });

  it("marks a type as destructive with a DROP TYPE warning", async () => {
    setupConn((sql) => {
      if (sql.includes("pg_type")) {
        return Promise.resolve({ rows: [{ ddl: "CREATE TYPE public.ty1 AS ENUM ('a', 'b');" }] });
      }
      return Promise.resolve({ rows: [] });
    });
    const res = await request(buildApp())
      .post("/api/schema/ddl")
      .send({ db: "testdb", objects: [{ schema: "public", name: "ty1", type: "type" }] });
    expect(res.status).toBe(200);
    expect(res.body.destructive).toEqual([{ schema: "public", name: "ty1", type: "type" }]);
    expect(res.body.sql).toContain("DESTRUCTIVE");
    expect(res.body.sql).toMatch(/DROP TYPE IF EXISTS/);
  });

  it("lists only the destructive objects among a mixed table+view selection", async () => {
    mockExecFile.mockImplementation((file, args, options, callback) => {
      const target = args[args.length - 1];
      if (target.includes("t1")) return callback(null, { stdout: pgDumpStdout("CREATE TABLE public.t1 (id int);"), stderr: "" });
      return callback(null, { stdout: pgDumpStdout("CREATE VIEW public.v1 AS SELECT 1;"), stderr: "" });
    });
    setupConn(() => Promise.resolve({ rows: [] }));
    const res = await request(buildApp())
      .post("/api/schema/ddl")
      .send({
        db: "testdb",
        objects: [
          { schema: "public", name: "v1", type: "view" },
          { schema: "public", name: "t1", type: "table" },
        ],
      });
    expect(res.status).toBe(200);
    expect(res.body.destructive).toEqual([{ schema: "public", name: "v1", type: "view" }]);
  });

  it("returns 400 with no pool lookup when objects is missing or empty", async () => {
    mockGetConnection.mockReturnValue({ meta: { database: "testdb" } });
    const res = await request(buildApp()).post("/api/schema/ddl").send({ db: "testdb", objects: [] });
    expect(res.status).toBe(400);
    expect(mockGetPoolForDatabase).not.toHaveBeenCalled();
  });
});

// A malformed `db` (an array from `?db=x&db=y`, say) is rejected by
// getPoolForDatabase before it can reach pg — see
// tests/schemaConnections.test.js for that. What these cover is the routes'
// own job: reporting it as the caller's 400, not a server-side 500.
describe("schema routes — a rejected database name is reported as a client error", () => {
  beforeEach(() => {
    mockGetConnection.mockReset().mockReturnValue({ meta: { database: "testdb" } });
    mockGetPoolForDatabase.mockReset().mockRejectedValue(
      new InvalidConnectionParamsError("database must be a non-empty string.")
    );
  });

  it("GET /api/schema/tree answers 400, not 500", async () => {
    const res = await request(buildApp()).get("/api/schema/tree").query({ db: ["x", "y"] });
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/database must be a non-empty string/i);
  });

  it("POST /api/schema/ddl answers 400, not 500", async () => {
    const res = await request(buildApp())
      .post("/api/schema/ddl")
      .send({ db: ["x", "y"], objects: [{ schema: "public", name: "t1", type: "table" }] });
    expect(res.status).toBe(400);
  });

  it("an ordinary failure is still a 500 — only the malformed-input case is reclassified", async () => {
    mockGetPoolForDatabase.mockReset().mockRejectedValue(new Error("connection refused"));
    const res = await request(buildApp()).get("/api/schema/tree").query({ db: "reporting" });
    expect(res.status).toBe(500);
    expect(res.body.error).toBe("connection refused");
  });
});
