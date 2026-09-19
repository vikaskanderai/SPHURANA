import { describe, it, expect, vi, beforeEach } from "vitest";
import express from "express";
import request from "supertest";

const mockGetConnection = vi.fn();
const mockGetConnections = vi.fn();
const mockSetConnection = vi.fn();
const mockCloseConnection = vi.fn().mockResolvedValue(undefined);
class MockConnectionLimitError extends Error {}
vi.mock("../../server/connectionStore.js", () => ({
  getConnection: (...a) => mockGetConnection(...a),
  getConnections: (...a) => mockGetConnections(...a),
  setConnection: (...a) => mockSetConnection(...a),
  closeConnection: (...a) => mockCloseConnection(...a),
  ConnectionLimitError: MockConnectionLimitError,
}));

const mockGetLogStream = vi.fn().mockReturnValue(null);
vi.mock("../../server/logStreamStore.js", () => ({
  getLogStream: (...a) => mockGetLogStream(...a),
}));

const mockStopInternal = vi.fn().mockResolvedValue(undefined);
vi.mock("../../server/routes/logStream.js", () => ({
  stopInternal: (...a) => mockStopInternal(...a),
}));

let clientConnectImpl = () => Promise.resolve();
let clientQueryImpl = () => Promise.resolve({ rows: [] });
const clientEnd = vi.fn().mockResolvedValue(undefined);
const ClientCtor = vi.fn().mockImplementation(function (opts) {
  this.options = opts;
  this.connect = (...a) => clientConnectImpl(...a);
  this.query = (...a) => clientQueryImpl(...a);
  this.end = clientEnd;
  this.on = vi.fn(); // real pg.Client is an EventEmitter; guardClientErrors() calls .on("error", ...)
});

let poolQueryImpl = () => Promise.resolve({ rows: [{ datname: "postgres" }] });
const poolEnd = vi.fn().mockResolvedValue(undefined);
const PoolCtor = vi.fn().mockImplementation(function (opts) {
  this.options = opts;
  this.query = (...a) => poolQueryImpl(...a);
  this.end = poolEnd;
  this.on = vi.fn(); // real pg.Pool is an EventEmitter; guardPoolErrors() calls .on("error", ...)
});

vi.mock("pg", () => ({ default: { Client: ClientCtor, Pool: PoolCtor } }));

const { dbRouter } = await import("../../server/routes/db.js");

function buildApp() {
  const app = express();
  app.use(express.json());
  // Fixed sessionID stand-in — the real app gets this from express-session.
  app.use((req, _res, next) => { req.sessionID = "test-session"; next(); });
  app.use("/api/db", dbRouter);
  return app;
}

describe("POST /api/db/test", () => {
  beforeEach(() => {
    clientConnectImpl = () => Promise.resolve();
    clientQueryImpl = () => Promise.resolve({ rows: [{ "?column?": 1 }] });
    clientEnd.mockClear();
    ClientCtor.mockClear();
  });

  it("returns ok:true when connect + SELECT 1 both succeed, and always ends the client", async () => {
    const res = await request(buildApp()).post("/api/db/test").send({ host: "localhost", port: 5432, database: "postgres", user: "u", password: "p" });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ ok: true });
    expect(clientEnd).toHaveBeenCalledTimes(1);
  });

  it("returns 400 with the driver's error message when connect fails, and still ends the client", async () => {
    clientConnectImpl = () => Promise.reject(new Error("password authentication failed for user \"u\""));
    const res = await request(buildApp()).post("/api/db/test").send({ host: "localhost", port: 5432, database: "postgres", user: "u", password: "wrong" });
    expect(res.status).toBe(400);
    expect(res.body).toEqual({ ok: false, error: 'password authentication failed for user "u"' });
    expect(clientEnd).toHaveBeenCalledTimes(1);
  });

  it("defaults the port to 5432 when omitted", async () => {
    await request(buildApp()).post("/api/db/test").send({ host: "localhost", database: "postgres", user: "u", password: "p" });
    expect(ClientCtor).toHaveBeenCalledWith(expect.objectContaining({ port: 5432 }));
  });

  it("defaults the port to 5432 when given a non-numeric string", async () => {
    await request(buildApp()).post("/api/db/test").send({ host: "localhost", port: "not-a-number", database: "postgres", user: "u", password: "p" });
    expect(ClientCtor).toHaveBeenCalledWith(expect.objectContaining({ port: 5432 }));
  });

  it("ssl:'prefer' retries without SSL when the server rejects the SSL request, and still succeeds", async () => {
    let call = 0;
    clientConnectImpl = () => {
      call++;
      // First attempt is with SSL requested; pg itself throws this exact
      // error (not a graceful fallback) when the server replies 'N'.
      if (call === 1) return Promise.reject(new Error("The server does not support SSL connections"));
      return Promise.resolve();
    };
    const res = await request(buildApp()).post("/api/db/test").send({ host: "h", database: "d", user: "u", password: "p", ssl: "prefer" });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ ok: true });
    expect(ClientCtor).toHaveBeenCalledTimes(2);
    expect(ClientCtor.mock.calls[0][0].ssl).toEqual({ rejectUnauthorized: false });
    expect(ClientCtor.mock.calls[1][0].ssl).toBe(false);
    expect(clientEnd).toHaveBeenCalledTimes(2); // both attempts' clients get cleaned up
  });

  it("ssl:'prefer' does NOT retry for a real auth failure (only for SSL-unsupported)", async () => {
    clientConnectImpl = () => Promise.reject(new Error("password authentication failed"));
    const res = await request(buildApp()).post("/api/db/test").send({ host: "h", database: "d", user: "u", password: "wrong", ssl: "prefer" });
    expect(res.status).toBe(400);
    expect(res.body.error).toBe("password authentication failed");
    expect(ClientCtor).toHaveBeenCalledTimes(1);
  });

  it("ssl:'require' makes exactly one attempt with an unverified TLS request, no fallback", async () => {
    clientConnectImpl = () => Promise.reject(new Error("The server does not support SSL connections"));
    const res = await request(buildApp()).post("/api/db/test").send({ host: "h", database: "d", user: "u", password: "p", ssl: "require" });
    expect(res.status).toBe(400);
    expect(ClientCtor).toHaveBeenCalledTimes(1);
    expect(ClientCtor.mock.calls[0][0].ssl).toEqual({ rejectUnauthorized: false });
  });

  it("ssl:'verify-full' requests real certificate verification", async () => {
    await request(buildApp()).post("/api/db/test").send({ host: "h", database: "d", user: "u", password: "p", ssl: "verify-full" });
    expect(ClientCtor.mock.calls[0][0].ssl).toEqual({ rejectUnauthorized: true });
  });

  it("ssl omitted defaults to no encryption", async () => {
    await request(buildApp()).post("/api/db/test").send({ host: "h", database: "d", user: "u", password: "p" });
    expect(ClientCtor.mock.calls[0][0].ssl).toBe(false);
  });
});

describe("POST /api/db/connect", () => {
  beforeEach(() => {
    poolQueryImpl = () => Promise.resolve({ rows: [] });
    poolEnd.mockClear();
    PoolCtor.mockClear();
    mockGetConnection.mockReset();
    mockGetConnections.mockReset().mockReturnValue({});
    mockSetConnection.mockReset();
    mockCloseConnection.mockClear();
    mockGetLogStream.mockClear().mockReturnValue(null);
    mockStopInternal.mockClear();
  });

  it("opens a pool, probes it, and stores the connection under 'primary' by default", async () => {
    const res = await request(buildApp()).post("/api/db/connect").send({ host: "h", port: 5432, database: "d", user: "u", password: "p" });
    expect(res.status).toBe(200);
    expect(res.body.ok).toBe(true);
    expect(mockSetConnection).toHaveBeenCalledWith("test-session", "primary", expect.objectContaining({
      meta: { name: "primary", host: "h", port: 5432, database: "d", user: "u" },
    }));
  });

  it("rejects and cleans up the pool (pool.end) when the probe query fails, without storing a connection", async () => {
    poolQueryImpl = () => Promise.reject(new Error("could not connect to server"));
    const res = await request(buildApp()).post("/api/db/connect").send({ host: "h", database: "d", user: "u", password: "p" });
    expect(res.status).toBe(400);
    expect(res.body).toEqual({ ok: false, error: "could not connect to server" });
    expect(poolEnd).toHaveBeenCalledTimes(1);
    expect(mockSetConnection).not.toHaveBeenCalled();
  });

  it("uses a custom connection name when 'name' is given in the body", async () => {
    await request(buildApp()).post("/api/db/connect").send({ name: "secondary", host: "h", database: "d", user: "u", password: "p" });
    expect(mockSetConnection).toHaveBeenCalledWith("test-session", "secondary", expect.anything());
  });

  it("does NOT stop the log stream when connecting under a non-'primary' name, even if a stream is active", async () => {
    mockGetLogStream.mockReturnValue({ status: "active" });
    await request(buildApp()).post("/api/db/connect").send({ name: "secondary", host: "h", database: "d", user: "u", password: "p" });
    expect(mockStopInternal).not.toHaveBeenCalled();
  });

  it("stops an active log stream before replacing the 'primary' connection", async () => {
    mockGetLogStream.mockReturnValue({ status: "active" });
    await request(buildApp()).post("/api/db/connect").send({ host: "h", database: "d", user: "u", password: "p" });
    expect(mockStopInternal).toHaveBeenCalledTimes(1);
  });

  it("tears down every cached schema:<db> connection when the primary connection changes", async () => {
    mockGetConnections.mockReturnValue({
      primary: {}, "schema:reporting": {}, "schema:analytics": {}, secondary: {},
    });
    await request(buildApp()).post("/api/db/connect").send({ host: "h", database: "d", user: "u", password: "p" });
    const closedNames = mockCloseConnection.mock.calls.map(c => c[1]);
    expect(closedNames).toEqual(expect.arrayContaining(["schema:reporting", "schema:analytics"]));
    expect(closedNames).not.toContain("secondary");
  });

  it("ssl:'prefer' retries with a fresh plaintext pool (ending the failed SSL one) and stores the working pool", async () => {
    let call = 0;
    poolQueryImpl = () => {
      call++;
      if (call === 1) return Promise.reject(new Error("The server does not support SSL connections"));
      return Promise.resolve({ rows: [] });
    };
    const res = await request(buildApp()).post("/api/db/connect").send({ host: "h", database: "d", user: "u", password: "p", ssl: "prefer" });
    expect(res.status).toBe(200);
    expect(PoolCtor).toHaveBeenCalledTimes(2);
    expect(PoolCtor.mock.calls[0][0].ssl).toEqual({ rejectUnauthorized: false });
    expect(PoolCtor.mock.calls[1][0].ssl).toBe(false);
    expect(poolEnd).toHaveBeenCalledTimes(1); // only the failed first attempt is torn down
    expect(mockSetConnection).toHaveBeenCalledTimes(1); // the successful (2nd) pool is the one stored
  });

  // Regression coverage for a real, reproduced resource-exhaustion bug: a
  // session could open an unbounded number of named connections with no cap
  // at all — one session opening ~40 named connections pushed a real
  // Postgres server well past a realistic max_connections. setConnection now
  // enforces a per-session cap and throws ConnectionLimitError; the route
  // must end() the pool it already opened (or it leaks a real, live,
  // never-referenced-again connection to Postgres) and report 429.
  it("ends the newly-opened pool and returns 429 when the per-session connection cap is hit", async () => {
    mockSetConnection.mockImplementation(() => { throw new MockConnectionLimitError("cap hit"); });
    const res = await request(buildApp()).post("/api/db/connect").send({ name: "eleventh", host: "h", database: "d", user: "u", password: "p" });
    expect(res.status).toBe(429);
    expect(res.body).toEqual({ ok: false, error: "cap hit" });
    expect(poolEnd).toHaveBeenCalledTimes(1);
  });
});

describe("POST /api/db/disconnect", () => {
  beforeEach(() => {
    mockCloseConnection.mockClear();
    mockGetConnections.mockReset().mockReturnValue({});
    mockGetLogStream.mockClear().mockReturnValue(null);
  });

  it("closes the named connection, defaulting to 'primary'", async () => {
    const res = await request(buildApp()).post("/api/db/disconnect").send({});
    expect(res.body).toEqual({ ok: true });
    expect(mockCloseConnection).toHaveBeenCalledWith("test-session", "primary");
  });
});

describe("GET /api/db/status", () => {
  it("returns a map of connection name -> meta", async () => {
    mockGetConnections.mockReturnValue({
      primary: { meta: { host: "h1", database: "d1" } },
      "schema:reporting": { meta: { host: "h1", database: "reporting" } },
    });
    const res = await request(buildApp()).get("/api/db/status");
    expect(res.body).toEqual({
      primary: { host: "h1", database: "d1" },
      "schema:reporting": { host: "h1", database: "reporting" },
    });
  });
});

describe("GET /api/db/databases", () => {
  beforeEach(() => {
    mockGetConnection.mockReset();
    poolQueryImpl = () => Promise.resolve({ rows: [{ datname: "postgres" }, { datname: "app_prod" }] });
  });

  it("returns 409 when there is no active primary connection", async () => {
    mockGetConnection.mockReturnValue(undefined);
    const res = await request(buildApp()).get("/api/db/databases");
    expect(res.status).toBe(409);
  });

  it("returns the database name list, excluding templates via the query's own filter", async () => {
    mockGetConnection.mockReturnValue({ pool: { query: (...a) => poolQueryImpl(...a) } });
    const res = await request(buildApp()).get("/api/db/databases");
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ databases: ["postgres", "app_prod"] });
  });

  it("returns 500 with the DB error message on query failure", async () => {
    mockGetConnection.mockReturnValue({ pool: { query: () => Promise.reject(new Error("connection lost")) } });
    const res = await request(buildApp()).get("/api/db/databases");
    expect(res.status).toBe(500);
    expect(res.body.error).toBe("connection lost");
  });
});

// Regression coverage for a real, reproduced process crash: pg's own
// wire-protocol serializer (pg-protocol/dist/serializer.js) calls
// Buffer.byteLength(value) on every connection option with no type check —
// a non-string `user`/`database` (an array, object, or number sent in the
// JSON body) throws TypeError [ERR_INVALID_ARG_TYPE] synchronously inside a
// socket 'connect' callback, deep inside pg and outside any try/catch this
// app has, which crashes the whole Node process (not just the request) for
// every session. These assert the malformed value is rejected with a plain
// 400 BEFORE it ever reaches `new Client(...)` / `new Pool(...)` at all.
describe("non-string connection params never reach pg (crash prevention)", () => {
  beforeEach(() => {
    ClientCtor.mockClear();
    PoolCtor.mockClear();
  });

  it("POST /api/db/test: rejects a non-string database with 400 and never constructs a Client", async () => {
    const res = await request(buildApp()).post("/api/db/test").send({ host: "h", database: ["not", "a", "string"], user: "u", password: "p" });
    expect(res.status).toBe(400);
    expect(res.body.ok).toBe(false);
    expect(ClientCtor).not.toHaveBeenCalled();
  });

  it("POST /api/db/test: rejects a non-string user (object) with 400 and never constructs a Client", async () => {
    const res = await request(buildApp()).post("/api/db/test").send({ host: "h", database: "d", user: { role: "admin" }, password: "p" });
    expect(res.status).toBe(400);
    expect(ClientCtor).not.toHaveBeenCalled();
  });

  it("POST /api/db/test: rejects a numeric user with 400 and never constructs a Client", async () => {
    const res = await request(buildApp()).post("/api/db/test").send({ host: "h", database: "d", user: 12345, password: "p" });
    expect(res.status).toBe(400);
    expect(ClientCtor).not.toHaveBeenCalled();
  });

  it("POST /api/db/test: rejects a non-string password with 400 and never constructs a Client", async () => {
    const res = await request(buildApp()).post("/api/db/test").send({ host: "h", database: "d", user: "u", password: { x: 1 } });
    expect(res.status).toBe(400);
    expect(ClientCtor).not.toHaveBeenCalled();
  });

  it("POST /api/db/test: rejects a non-string host with 400 and never constructs a Client", async () => {
    const res = await request(buildApp()).post("/api/db/test").send({ host: [1, 2, 3], database: "d", user: "u", password: "p" });
    expect(res.status).toBe(400);
    expect(ClientCtor).not.toHaveBeenCalled();
  });

  it("POST /api/db/test: rejects missing required fields (undefined) with 400, not a crash", async () => {
    const res = await request(buildApp()).post("/api/db/test").send({ host: "h" });
    expect(res.status).toBe(400);
    expect(ClientCtor).not.toHaveBeenCalled();
  });

  it("POST /api/db/connect: rejects a non-string database with 400 and never constructs a Pool", async () => {
    const res = await request(buildApp()).post("/api/db/connect").send({ host: "h", database: { nested: true }, user: "u", password: "p" });
    expect(res.status).toBe(400);
    expect(res.body.ok).toBe(false);
    expect(PoolCtor).not.toHaveBeenCalled();
  });

  it("POST /api/db/connect: rejects a non-string user with 400 and never constructs a Pool", async () => {
    const res = await request(buildApp()).post("/api/db/connect").send({ host: "h", database: "d", user: [], password: "p" });
    expect(res.status).toBe(400);
    expect(PoolCtor).not.toHaveBeenCalled();
  });

  it("still accepts a perfectly normal, all-string body (no false positives)", async () => {
    const res = await request(buildApp()).post("/api/db/test").send({ host: "h", database: "d", user: "u", password: "p" });
    expect(res.status).toBe(200);
    expect(ClientCtor).toHaveBeenCalledTimes(1);
  });
});

// Regression coverage for a real, reproduced process crash: pg.Pool/Client
// are EventEmitters, and Node throws an unhandled 'error' event with zero
// listeners — crashing the whole process. Confirmed live: terminating one of
// Sphurana's own pooled connections via Activity Monitor (an ordinary user
// action) crashed the backend outright. Every Client/Pool this app creates
// must (a) have an 'error' listener attached before use, and (b) identify
// itself via application_name so Activity Monitor can exclude it from the
// killable list in the first place — see server/routes/activity.js.
describe("pool/client error-crash prevention and self-identification", () => {
  beforeEach(() => {
    clientConnectImpl = () => Promise.resolve();
    clientQueryImpl = () => Promise.resolve({ rows: [{ "?column?": 1 }] });
    ClientCtor.mockClear();
    PoolCtor.mockClear();
  });

  it("POST /api/db/test: attaches an 'error' listener to the Client before use", async () => {
    await request(buildApp()).post("/api/db/test").send({ host: "h", database: "d", user: "u", password: "p" });
    const clientInstance = ClientCtor.mock.instances[0];
    expect(clientInstance.on).toHaveBeenCalledWith("error", expect.any(Function));
  });

  it("POST /api/db/test: tags the Client with application_name 'sphurana'", async () => {
    await request(buildApp()).post("/api/db/test").send({ host: "h", database: "d", user: "u", password: "p" });
    expect(ClientCtor).toHaveBeenCalledWith(expect.objectContaining({ application_name: "sphurana" }));
  });

  it("POST /api/db/connect: attaches an 'error' listener to the Pool before use", async () => {
    mockGetConnection.mockReset();
    mockGetConnections.mockReset().mockReturnValue({});
    mockSetConnection.mockReset();
    mockCloseConnection.mockClear();
    poolQueryImpl = () => Promise.resolve({ rows: [] });
    await request(buildApp()).post("/api/db/connect").send({ host: "h", database: "d", user: "u", password: "p" });
    const poolInstance = PoolCtor.mock.instances[0];
    expect(poolInstance.on).toHaveBeenCalledWith("error", expect.any(Function));
  });

  it("POST /api/db/connect: tags the Pool with application_name 'sphurana'", async () => {
    mockGetConnection.mockReset();
    mockGetConnections.mockReset().mockReturnValue({});
    mockSetConnection.mockReset();
    mockCloseConnection.mockClear();
    poolQueryImpl = () => Promise.resolve({ rows: [] });
    await request(buildApp()).post("/api/db/connect").send({ host: "h", database: "d", user: "u", password: "p" });
    expect(PoolCtor).toHaveBeenCalledWith(expect.objectContaining({ application_name: "sphurana" }));
  });
});
