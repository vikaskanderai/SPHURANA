import { describe, it, expect, vi, beforeEach } from "vitest";

const mockGetConnection = vi.fn();
const mockSetConnection = vi.fn();
class MockConnectionLimitError extends Error {}
vi.mock("../server/connectionStore.js", () => ({
  getConnection: (...a) => mockGetConnection(...a),
  setConnection: (...a) => mockSetConnection(...a),
  ConnectionLimitError: MockConnectionLimitError,
}));

const mockPoolQuery = vi.fn().mockResolvedValue({ rows: [{ "?column?": 1 }] });
const mockPoolEnd = vi.fn().mockResolvedValue(undefined);
const PoolCtor = vi.fn().mockImplementation(function (opts) {
  this.options = opts;
  this.query = mockPoolQuery;
  this.end = mockPoolEnd;
  this.on = vi.fn(); // real pg.Pool is an EventEmitter; guardPoolErrors() calls .on("error", ...)
});
vi.mock("pg", () => ({ default: { Pool: PoolCtor } }));

const { getPoolForDatabase } = await import("../server/schemaConnections.js");
const { InvalidConnectionParamsError } = await import("../server/validateConnectionParams.js");

describe("getPoolForDatabase", () => {
  beforeEach(() => {
    mockGetConnection.mockReset();
    mockSetConnection.mockReset();
    mockPoolQuery.mockClear().mockResolvedValue({ rows: [{ "?column?": 1 }] });
    mockPoolEnd.mockClear();
    PoolCtor.mockClear();
  });

  it("throws when there is no primary connection for the session", async () => {
    mockGetConnection.mockReturnValue(undefined);
    await expect(getPoolForDatabase("sess", "otherdb")).rejects.toThrow("No active database connection.");
  });

  it("reuses the primary pool directly when the requested database matches the primary connection's own database", async () => {
    const primaryPool = { options: { database: "sphurana_test" } };
    mockGetConnection.mockImplementation((_id, name) => (name === "primary" ? { pool: primaryPool, meta: { database: "sphurana_test" } } : undefined));

    const pool = await getPoolForDatabase("sess", "sphurana_test");
    expect(pool).toBe(primaryPool);
    expect(PoolCtor).not.toHaveBeenCalled(); // no new connection opened
  });

  it("returns an already-cached schema:<db> pool without opening a new one", async () => {
    const primaryPool = { options: { database: "primary_db" } };
    const cachedPool = { options: { database: "otherdb" } };
    mockGetConnection.mockImplementation((_id, name) => {
      if (name === "primary") return { pool: primaryPool, meta: { database: "primary_db" } };
      if (name === "schema:otherdb") return { pool: cachedPool, meta: {} };
      return undefined;
    });

    const pool = await getPoolForDatabase("sess", "otherdb");
    expect(pool).toBe(cachedPool);
    expect(PoolCtor).not.toHaveBeenCalled();
  });

  it("opens and caches a new pool (copying host/port/user/password/ssl from the primary) when nothing is cached yet", async () => {
    const primaryPool = {
      options: { host: "db.internal", port: 5432, user: "alice", password: "secret", ssl: false, database: "primary_db" },
    };
    mockGetConnection.mockImplementation((_id, name) => (name === "primary" ? { pool: primaryPool, meta: { database: "primary_db" } } : undefined));

    const pool = await getPoolForDatabase("sess-42", "reporting");

    expect(PoolCtor).toHaveBeenCalledWith({
      host: "db.internal", port: 5432, user: "alice", password: "secret", ssl: false,
      database: "reporting", max: 3, application_name: "sphurana",
    });
    // Fails fast with a tagged probe query so an inaccessible database surfaces immediately.
    expect(mockPoolQuery).toHaveBeenCalledWith("/* sphurana:internal */ SELECT 1");
    expect(mockSetConnection).toHaveBeenCalledWith(
      "sess-42", "schema:reporting",
      expect.objectContaining({ pool, meta: expect.objectContaining({ database: "reporting" }) })
    );
  });

  // Every pg.Pool/Client this app opens gets an 'error' listener attached —
  // without one, Node's EventEmitter contract means an unhandled 'error'
  // event throws synchronously and crashes the whole process (reproduced
  // directly against a real Postgres server: terminating one of Sphurana's
  // own pooled backends crashed the entire backend with no malformed input
  // at all).
  it("attaches an 'error' listener to the new pool before it's ever used", async () => {
    const primaryPool = { options: { host: "h", port: 5432, user: "u", password: "p", ssl: false, database: "primary_db" } };
    mockGetConnection.mockImplementation((_id, name) => (name === "primary" ? { pool: primaryPool, meta: { database: "primary_db" } } : undefined));

    const pool = await getPoolForDatabase("sess", "reporting");
    expect(pool.on).toHaveBeenCalledWith("error", expect.any(Function));
  });

  it("propagates the probe-query failure instead of caching a pool for a database the role can't access", async () => {
    const primaryPool = { options: { host: "h", port: 5432, user: "u", password: "p", ssl: false, database: "primary_db" } };
    mockGetConnection.mockImplementation((_id, name) => (name === "primary" ? { pool: primaryPool, meta: { database: "primary_db" } } : undefined));
    mockPoolQuery.mockRejectedValueOnce(new Error("permission denied for database restricted_db"));

    await expect(getPoolForDatabase("sess", "restricted_db")).rejects.toThrow("permission denied");
    expect(mockSetConnection).not.toHaveBeenCalled();
  });

  // Regression coverage for a real bug: the pool created to validate access
  // to `dbName` was never end()'d on failure, orphaning it — nothing else
  // held a reference to close it, so it sat open until process restart.
  it("ends the pool on a failed probe query instead of leaking it (bug: orphaned pool on validation failure)", async () => {
    const primaryPool = { options: { host: "h", port: 5432, user: "u", password: "p", ssl: false, database: "primary_db" } };
    mockGetConnection.mockImplementation((_id, name) => (name === "primary" ? { pool: primaryPool, meta: { database: "primary_db" } } : undefined));
    mockPoolQuery.mockRejectedValueOnce(new Error("permission denied for database restricted_db"));

    await expect(getPoolForDatabase("sess", "restricted_db")).rejects.toThrow("permission denied");
    expect(mockPoolEnd).toHaveBeenCalledTimes(1);
  });

  // Regression coverage for a real, reproduced resource-exhaustion bug: this
  // path (Schema Diff / Script Generator browsing a new database) is one of
  // two ways a session could open an unbounded number of named connections.
  // The new pool is fully opened and probe-validated by the time
  // setConnection's cap check runs, so on ConnectionLimitError it must be
  // end()'d here too, or it leaks a real, live connection to Postgres.
  // Regression coverage for a real, reproduced process crash: `?db=x&db=y`
  // makes Express hand this function an ARRAY, which reaches `new Pool({
  // database })` and throws inside pg's socket callback — uncatchable by the
  // route's try/catch or the pool's own 'error' handler, so the whole process
  // dies for every session. Guarded here because this is the single point
  // every caller's database name funnels through on its way to pg.
  describe("rejects a non-string database name before it can reach pg", () => {
    beforeEach(() => {
      const primaryPool = { options: { host: "h", port: 5432, user: "u", password: "p", ssl: false, database: "primary_db" } };
      mockGetConnection.mockImplementation((_id, name) => (name === "primary" ? { pool: primaryPool, meta: { database: "primary_db" } } : undefined));
    });

    for (const [label, value] of [
      ["an array (?db=x&db=y)", ["x", "y"]],
      ["an object (?db[a]=1)", { a: "1" }],
      ["a number", 42],
      ["an empty string", ""],
      ["undefined", undefined],
    ]) {
      it(`throws InvalidConnectionParamsError for ${label}, without constructing a Pool`, async () => {
        await expect(getPoolForDatabase("sess", value)).rejects.toThrow(InvalidConnectionParamsError);
        expect(PoolCtor).not.toHaveBeenCalled();
      });
    }

    it("still opens a pool for an ordinary string name", async () => {
      await expect(getPoolForDatabase("sess", "reporting")).resolves.toBeDefined();
      expect(PoolCtor).toHaveBeenCalledTimes(1);
    });
  });

  it("ends the newly-opened pool (not just leaves it) when the per-session connection cap is hit", async () => {
    const primaryPool = { options: { host: "h", port: 5432, user: "u", password: "p", ssl: false, database: "primary_db" } };
    mockGetConnection.mockImplementation((_id, name) => (name === "primary" ? { pool: primaryPool, meta: { database: "primary_db" } } : undefined));
    mockSetConnection.mockImplementation(() => { throw new MockConnectionLimitError("cap hit"); });

    await expect(getPoolForDatabase("sess", "reporting")).rejects.toThrow("cap hit");
    expect(mockPoolEnd).toHaveBeenCalledTimes(1);
  });
});
