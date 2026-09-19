import { describe, it, expect, vi, beforeEach } from "vitest";
import express from "express";
import request from "supertest";

// Source: `orders` has a `discount` column with a CHECK constraint on it.
// Target: both are gone. This is the exact shape that broke the generated
// migration — see the describe block below.
const SOURCE = {
  columns: [
    { schema: "public", table_name: "orders", column_name: "id", ordinal: 1, data_type: "integer", nullable: false, column_default: null },
    { schema: "public", table_name: "orders", column_name: "discount", ordinal: 2, data_type: "integer", nullable: true, column_default: null },
  ],
  constraints: [
    { schema: "public", table_name: "orders", name: "orders_discount_check", definition: "CHECK ((discount >= 0))" },
  ],
};
const TARGET = {
  columns: [
    { schema: "public", table_name: "orders", column_name: "id", ordinal: 1, data_type: "integer", nullable: false, column_default: null },
  ],
  constraints: [],
};

const sideFor = new Map(); // host -> schema fixture

const PoolCtor = vi.fn().mockImplementation(function (opts) {
  this.options = opts;
  const fixture = sideFor.get(opts.host);
  this.query = (sql) => {
    if (sql.includes("pg_attribute")) return Promise.resolve({ rows: fixture.columns });
    if (sql.includes("pg_constraint")) return Promise.resolve({ rows: fixture.constraints });
    return Promise.resolve({ rows: [] }); // views/routines/types/indexes, and the SELECT 1 probe
  };
  this.end = vi.fn().mockResolvedValue(undefined);
  this.on = vi.fn();
});
vi.mock("pg", () => ({ default: { Pool: PoolCtor } }));

// pg_dump only feeds the side-by-side display; failing it makes the route
// fall back to the statement lines, which is what this asserts ordering on.
vi.mock("node:child_process", () => ({
  execFile: (_file, _args, _opts, cb) => cb(new Error("pg_dump unavailable in test")),
}));

const { diffRouter } = await import("../../server/routes/schemaDiff.js");

function buildApp() {
  const app = express();
  app.use(express.json());
  app.use("/api/diff", diffRouter);
  return app;
}

const side = (host) => ({ host, database: "d", user: "u", password: "p", port: 5432 });

// Regression coverage for a real, reproduced failure: the generated migration
// broke on its own output. Postgres silently auto-drops any constraint that
// depends on a column when that column is dropped, so emitting column drops
// before constraint drops left the script's own later DROP CONSTRAINT failing
// with "constraint ... does not exist" — halting partway through, after it had
// already applied real changes. Confirmed against a real server in both
// orders: the old order halts, the new one runs to completion.
describe("POST /api/diff/compare — generated migration drops constraints before columns", () => {
  beforeEach(() => {
    PoolCtor.mockClear();
    sideFor.clear();
    sideFor.set("src", SOURCE);
    sideFor.set("tgt", TARGET);
  });

  it("puts DROP CONSTRAINT before DROP COLUMN in migrationSql", async () => {
    const res = await request(buildApp())
      .post("/api/diff/compare")
      .send({ source: side("src"), target: side("tgt") });

    expect(res.status).toBe(200);
    const sql = res.body.migrationSql;
    const dropConstraint = sql.indexOf("DROP CONSTRAINT");
    const dropColumn = sql.indexOf("DROP COLUMN");
    expect(dropConstraint).toBeGreaterThanOrEqual(0);
    expect(dropColumn).toBeGreaterThanOrEqual(0);
    expect(dropConstraint).toBeLessThan(dropColumn);
  });

  it("orders the displayed diff lines the same way, so the preview matches what would run", async () => {
    const res = await request(buildApp())
      .post("/api/diff/compare")
      .send({ source: side("src"), target: side("tgt") });

    const table = res.body.diffs.find(d => d.type === "table");
    const text = table.lines.map(l => l.t);
    const dropConstraint = text.findIndex(t => t.includes("DROP CONSTRAINT"));
    const dropColumn = text.findIndex(t => t.includes("DROP COLUMN"));
    expect(dropConstraint).toBeLessThan(dropColumn);
  });

  it("still puts ADD CONSTRAINT last, after the column that it covers exists", async () => {
    // Reverse the sides: now the column and its constraint are being ADDED.
    sideFor.set("src", TARGET);
    sideFor.set("tgt", SOURCE);

    const res = await request(buildApp())
      .post("/api/diff/compare")
      .send({ source: side("src"), target: side("tgt") });

    const sql = res.body.migrationSql;
    expect(sql.indexOf("ADD COLUMN")).toBeLessThan(sql.indexOf("ADD CONSTRAINT"));
  });
});
