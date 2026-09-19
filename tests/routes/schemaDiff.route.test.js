import { describe, it, expect, vi, beforeEach } from "vitest";
import express from "express";
import request from "supertest";

// Route-level coverage for the SSL-retry path in schemaDiff.js's /compare
// route (openValidatedPool -> connectWithSslMode). Previously only the pure
// connectWithSslMode logic (tests/pgSsl.test.js) and db.js's own mocked SSL
// retry (tests/routes/db.route.test.js) were covered — nothing exercised
// this route actually wiring that retry up for BOTH the source and target
// connections of a schema comparison.
let sslUnsupportedHosts;
const poolEnd = vi.fn().mockResolvedValue(undefined);
const PoolCtor = vi.fn().mockImplementation(function (opts) {
  this.options = opts;
  // Every real schema-fetch query (fetchFullSchema issues 6 per side) also
  // flows through here — only reject the connectivity probe/any query when
  // this pool's connection used SSL AND its host is flagged as SSL-unsupported.
  this.query = () => {
    if (opts.ssl && sslUnsupportedHosts.has(opts.host)) {
      return Promise.reject(new Error("The server does not support SSL connections"));
    }
    return Promise.resolve({ rows: [] });
  };
  this.end = poolEnd;
  this.on = vi.fn(); // real pg.Pool is an EventEmitter; guardPoolErrors() calls .on("error", ...)
});
vi.mock("pg", () => ({ default: { Pool: PoolCtor } }));

const { diffRouter } = await import("../../server/routes/schemaDiff.js");

function buildApp() {
  const app = express();
  app.use(express.json());
  app.use("/api/schema-diff", diffRouter);
  return app;
}

const side = (host, extra = {}) => ({ host, database: "d", user: "u", password: "p", port: 5432, ...extra });

describe("POST /api/schema-diff/compare — SSL-retry wiring", () => {
  beforeEach(() => {
    sslUnsupportedHosts = new Set();
    PoolCtor.mockClear();
    poolEnd.mockClear();
  });

  it("source ssl:'prefer' retries without SSL when the server rejects encryption, and the compare still succeeds", async () => {
    sslUnsupportedHosts.add("source-host");
    const res = await request(buildApp())
      .post("/api/schema-diff/compare")
      .send({ source: side("source-host", { ssl: "prefer" }), target: side("target-host") });

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ diffs: [], summary: {} });

    // 2 attempts for source (ssl object, then ssl:false) + 1 for target (no ssl requested).
    expect(PoolCtor).toHaveBeenCalledTimes(3);
    const sourceCalls = PoolCtor.mock.calls.filter(c => c[0].host === "source-host");
    expect(sourceCalls).toHaveLength(2);
    expect(sourceCalls[0][0].ssl).toEqual({ rejectUnauthorized: false });
    expect(sourceCalls[1][0].ssl).toBe(false);
  });

  it("target ssl:'prefer' retries without SSL independently of the source connection", async () => {
    sslUnsupportedHosts.add("target-host");
    const res = await request(buildApp())
      .post("/api/schema-diff/compare")
      .send({ source: side("source-host"), target: side("target-host", { ssl: "prefer" }) });

    expect(res.status).toBe(200);
    const targetCalls = PoolCtor.mock.calls.filter(c => c[0].host === "target-host");
    expect(targetCalls).toHaveLength(2);
    expect(targetCalls[0][0].ssl).toEqual({ rejectUnauthorized: false });
    expect(targetCalls[1][0].ssl).toBe(false);
  });

  it("both sides retry independently when both are ssl:'prefer' against SSL-unsupported servers", async () => {
    sslUnsupportedHosts.add("source-host");
    sslUnsupportedHosts.add("target-host");
    const res = await request(buildApp())
      .post("/api/schema-diff/compare")
      .send({ source: side("source-host", { ssl: "prefer" }), target: side("target-host", { ssl: "prefer" }) });

    expect(res.status).toBe(200);
    expect(PoolCtor).toHaveBeenCalledTimes(4);
    // 2 discarded SSL-attempt pools (one per side, cleaned up inside
    // openValidatedPool's retry) + the 2 successful pools the route itself
    // closes in its finally block once the compare is done.
    expect(poolEnd).toHaveBeenCalledTimes(4);
  });

  it("source ssl:'require' makes exactly one attempt and fails the whole compare with a labeled error, no retry", async () => {
    sslUnsupportedHosts.add("source-host");
    const res = await request(buildApp())
      .post("/api/schema-diff/compare")
      .send({ source: side("source-host", { ssl: "require" }), target: side("target-host") });

    expect(res.status).toBe(400);
    expect(res.body.error).toBe("Source connection failed: The server does not support SSL connections");
    const sourceCalls = PoolCtor.mock.calls.filter(c => c[0].host === "source-host");
    expect(sourceCalls).toHaveLength(1);
    // Never even attempts the target once the source connection fails.
    expect(PoolCtor.mock.calls.some(c => c[0].host === "target-host")).toBe(false);
  });

  it("target ssl:'require' failing is reported as a Target error, distinct from a Source failure", async () => {
    sslUnsupportedHosts.add("target-host");
    const res = await request(buildApp())
      .post("/api/schema-diff/compare")
      .send({ source: side("source-host"), target: side("target-host", { ssl: "require" }) });

    expect(res.status).toBe(400);
    expect(res.body.error).toBe("Target connection failed: The server does not support SSL connections");
  });

  it("ends and discards the pool from a failed SSL attempt before retrying in the clear (no connection leak)", async () => {
    sslUnsupportedHosts.add("source-host");
    await request(buildApp())
      .post("/api/schema-diff/compare")
      .send({ source: side("source-host", { ssl: "prefer" }), target: side("target-host") });
    // 1 discarded SSL-attempt pool (source) + the 2 successful pools (source
    // retry + target) the route closes once the compare finishes.
    expect(poolEnd).toHaveBeenCalledTimes(3);
  });
});

// Regression coverage for a real, reproduced process crash: pg's own
// wire-protocol serializer calls Buffer.byteLength(value) on every
// connection option with no type check — a non-string `user`/`database`
// throws synchronously deep inside pg (outside any try/catch this app has)
// and crashes the whole Node process. /compare builds TWO connection configs
// straight from the request body (source and target), so both need this
// guard, and it must reject before either ever reaches `new Pool(...)`.
describe("POST /api/schema-diff/compare — non-string connection params never reach pg (crash prevention)", () => {
  beforeEach(() => {
    sslUnsupportedHosts = new Set();
    PoolCtor.mockClear();
  });

  it("rejects a non-string source.database with 400 and never constructs a Pool", async () => {
    const res = await request(buildApp())
      .post("/api/schema-diff/compare")
      .send({ source: side("source-host", { database: ["x"] }), target: side("target-host") });
    expect(res.status).toBe(400);
    expect(PoolCtor).not.toHaveBeenCalled();
  });

  it("rejects a non-string source.user (object) with 400 and never constructs a Pool", async () => {
    const res = await request(buildApp())
      .post("/api/schema-diff/compare")
      .send({ source: side("source-host", { user: { role: "admin" } }), target: side("target-host") });
    expect(res.status).toBe(400);
    expect(PoolCtor).not.toHaveBeenCalled();
  });

  it("rejects a non-string target.database with 400, even when source is entirely valid", async () => {
    const res = await request(buildApp())
      .post("/api/schema-diff/compare")
      .send({ source: side("source-host"), target: side("target-host", { database: 42 }) });
    expect(res.status).toBe(400);
    expect(PoolCtor).not.toHaveBeenCalled();
  });

  it("rejects a non-string target.user with 400 and never constructs a Pool", async () => {
    const res = await request(buildApp())
      .post("/api/schema-diff/compare")
      .send({ source: side("source-host"), target: side("target-host", { user: [1, 2] }) });
    expect(res.status).toBe(400);
    expect(PoolCtor).not.toHaveBeenCalled();
  });

  it("still accepts a perfectly normal, all-string body (no false positives)", async () => {
    const res = await request(buildApp())
      .post("/api/schema-diff/compare")
      .send({ source: side("source-host"), target: side("target-host") });
    expect(res.status).toBe(200);
    expect(PoolCtor).toHaveBeenCalledTimes(2);
  });
});
