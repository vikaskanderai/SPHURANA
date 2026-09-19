import { describe, it, expect, vi, beforeEach } from "vitest";
import express from "express";
import request from "supertest";

const mockScanForPostgres = vi.fn();
vi.mock("../../server/networkScan.js", () => ({
  scanForPostgres: (...a) => mockScanForPostgres(...a),
  DEFAULT_PORTS: [5432, 5433, 5434, 5435],
}));

const { networkScanRouter } = await import("../../server/routes/networkScan.js");

function buildApp() {
  const app = express();
  app.use(express.json());
  app.use("/api/network/scan", networkScanRouter);
  return app;
}

describe("POST /api/network/scan — input validation", () => {
  beforeEach(() => {
    // Deliberately not chained (mockReset().mockResolvedValue(...)) — that
    // form, inside a beforeEach, causes Vitest to misattribute a phantom
    // "unhandled rejection" to a later test that overrides this mock with a
    // rejecting implementation, even though that rejection is correctly
    // awaited and caught by the route under test.
    mockScanForPostgres.mockReset();
    mockScanForPostgres.mockResolvedValue({ subnets: [], ports: [], servers: [] });
  });

  it("uses DEFAULT_PORTS when no port/ports given", async () => {
    const app = buildApp();
    await request(app).post("/api/network/scan").send({});
    expect(mockScanForPostgres).toHaveBeenCalledWith([5432, 5433, 5434, 5435]);
  });

  it("accepts a single 'port' and wraps it into a one-element array", async () => {
    const app = buildApp();
    await request(app).post("/api/network/scan").send({ port: 5432 });
    expect(mockScanForPostgres).toHaveBeenCalledWith([5432]);
  });

  it("coerces a string port to a number via Number()", async () => {
    const app = buildApp();
    await request(app).post("/api/network/scan").send({ port: "5433" });
    expect(mockScanForPostgres).toHaveBeenCalledWith([5433]);
  });

  it("accepts an explicit 'ports' array", async () => {
    const app = buildApp();
    await request(app).post("/api/network/scan").send({ ports: [5432, 15432] });
    expect(mockScanForPostgres).toHaveBeenCalledWith([5432, 15432]);
  });

  it("rejects 'ports' that isn't an array with 400", async () => {
    const app = buildApp();
    const res = await request(app).post("/api/network/scan").send({ ports: "5432" });
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/must be an array/i);
    expect(mockScanForPostgres).not.toHaveBeenCalled();
  });

  it("rejects an empty ports array with 400", async () => {
    const app = buildApp();
    const res = await request(app).post("/api/network/scan").send({ ports: [] });
    expect(res.status).toBe(400);
  });

  it("rejects a port of 0 (out of the 1-65535 range) with 400", async () => {
    const app = buildApp();
    const res = await request(app).post("/api/network/scan").send({ port: 0 });
    expect(res.status).toBe(400);
  });

  it("rejects a port above 65535 with 400", async () => {
    const app = buildApp();
    const res = await request(app).post("/api/network/scan").send({ port: 70000 });
    expect(res.status).toBe(400);
  });

  it("rejects a non-integer port (e.g. 5432.5) with 400", async () => {
    const app = buildApp();
    const res = await request(app).post("/api/network/scan").send({ port: 5432.5 });
    expect(res.status).toBe(400);
  });

  it("rejects a port that is NaN after coercion (e.g. the literal string 'abc') with 400 rather than passing NaN through", async () => {
    const app = buildApp();
    const res = await request(app).post("/api/network/scan").send({ port: "abc" });
    expect(res.status).toBe(400);
    expect(mockScanForPostgres).not.toHaveBeenCalled();
  });

  it("rejects the request if ANY port in a 'ports' array is invalid, not just all-invalid", async () => {
    const app = buildApp();
    const res = await request(app).post("/api/network/scan").send({ ports: [5432, 99999] });
    expect(res.status).toBe(400);
    expect(mockScanForPostgres).not.toHaveBeenCalled();
  });

  it("returns 500 with the underlying error message if scanForPostgres throws", async () => {
    mockScanForPostgres.mockImplementation(() => Promise.reject(new Error("EPERM: raw socket not permitted")));
    const app = buildApp();
    const res = await request(app).post("/api/network/scan").send({});
    expect(res.status).toBe(500);
    expect(res.body.error).toBe("EPERM: raw socket not permitted");
  });

  it("returns the scan result as-is on success", async () => {
    const fakeResult = { subnets: ["192.168.1.0/24"], ports: [5432], servers: [{ host: "192.168.1.5", port: 5432 }] };
    mockScanForPostgres.mockResolvedValue(fakeResult);
    const app = buildApp();
    const res = await request(app).post("/api/network/scan").send({ port: 5432 });
    expect(res.status).toBe(200);
    expect(res.body).toEqual(fakeResult);
  });
});

// Regression coverage for a real bug: a scan sweeps real sockets against
// every host on every local subnet — with no throttle, concurrent requests
// (several tabs, a slow scan someone retries, scripted abuse) each launch
// their own full sweep at once, amplifying that traffic. Single-flight
// makes an identical concurrent scan share the one already running instead
// of starting a redundant one, and refuses a differently-scoped concurrent
// scan outright until the first finishes.
//
// Two requests are raced by handing both to a single Promise.all([...]) —
// Promise.all dispatches every item's own request (via its internal
// Promise.resolve(item).then(...)) synchronously, back to back, in the same
// tick, before this test ever awaits anything. That reproduces the real
// race (two nearly-simultaneous requests) without needing to hand-time how
// many event-loop ticks supertest's own dispatch takes internally.
const SCAN_DELAY_MS = 40;
function delayedResult(result) {
  return () => new Promise(resolve => setTimeout(() => resolve(result), SCAN_DELAY_MS));
}
function delayedError(err) {
  return () => new Promise((_resolve, reject) => setTimeout(() => reject(err), SCAN_DELAY_MS));
}

describe("POST /api/network/scan — single-flight / concurrency throttle", () => {
  beforeEach(() => {
    mockScanForPostgres.mockReset();
  });

  it("a second request with the SAME ports arriving while one is in flight shares its result, without launching a second sweep", async () => {
    const app = buildApp();
    const fakeResult = { subnets: [], ports: [5432], servers: [{ host: "10.0.0.5", port: 5432 }] };
    mockScanForPostgres.mockImplementation(delayedResult(fakeResult));

    const [res1, res2] = await Promise.all([
      request(app).post("/api/network/scan").send({ port: 5432 }),
      request(app).post("/api/network/scan").send({ port: 5432 }),
    ]);

    expect(res1.status).toBe(200);
    expect(res2.status).toBe(200);
    expect(res1.body).toEqual(fakeResult);
    expect(res2.body).toEqual(fakeResult);
    // Only ONE real scan ever ran — the second request rode along on it.
    expect(mockScanForPostgres).toHaveBeenCalledTimes(1);
  });

  it("a second request with DIFFERENT ports arriving while one is in flight is refused with 429, not queued or run concurrently", async () => {
    const app = buildApp();
    mockScanForPostgres.mockImplementation(delayedResult({ subnets: [], ports: [5432], servers: [] }));

    const [res1, res2] = await Promise.all([
      request(app).post("/api/network/scan").send({ port: 5432 }),
      request(app).post("/api/network/scan").send({ port: 15432 }),
    ]);

    // Whichever request's handler happened to run first got the real scan;
    // the other, scoped differently, was refused outright.
    const statuses = [res1.status, res2.status].sort();
    expect(statuses).toEqual([200, 429]);
    const refused = res1.status === 429 ? res1 : res2;
    expect(refused.body.error).toMatch(/already in progress/i);
    expect(mockScanForPostgres).toHaveBeenCalledTimes(1); // the second, refused scan never started
  });

  it("a request AFTER the in-flight scan finishes is not throttled — the slot is freed", async () => {
    const app = buildApp();
    mockScanForPostgres.mockImplementation(delayedResult({ subnets: [], ports: [5432], servers: [] }));

    const res1 = await request(app).post("/api/network/scan").send({ port: 5432 });
    expect(res1.status).toBe(200);

    const res2 = await request(app).post("/api/network/scan").send({ port: 5432 });
    expect(res2.status).toBe(200);
    expect(mockScanForPostgres).toHaveBeenCalledTimes(2);
  });

  it("the slot is freed even when the in-flight scan fails, so the next request isn't stuck throttled forever", async () => {
    const app = buildApp();
    mockScanForPostgres.mockImplementationOnce(delayedError(new Error("EPERM: raw socket not permitted")));

    const res1 = await request(app).post("/api/network/scan").send({ port: 5432 });
    expect(res1.status).toBe(500);

    mockScanForPostgres.mockResolvedValueOnce({ subnets: [], ports: [5432], servers: [] });
    const res2 = await request(app).post("/api/network/scan").send({ port: 5432 });
    expect(res2.status).toBe(200);
  });

  it("a rejecting shared (piggybacked) scan surfaces the same error to the follower request too", async () => {
    const app = buildApp();
    mockScanForPostgres.mockImplementation(delayedError(new Error("network unreachable")));

    const [res1, res2] = await Promise.all([
      request(app).post("/api/network/scan").send({ port: 5432 }),
      request(app).post("/api/network/scan").send({ port: 5432 }),
    ]);

    expect(res1.status).toBe(500);
    expect(res2.status).toBe(500);
    expect(res1.body.error).toBe("network unreachable");
    expect(res2.body.error).toBe("network unreachable");
    expect(mockScanForPostgres).toHaveBeenCalledTimes(1);
  });
});
