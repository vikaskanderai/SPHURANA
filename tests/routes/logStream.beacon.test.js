import { describe, it, expect, vi, beforeEach } from "vitest";
import express from "express";
import request from "supertest";

const mockGetConnection = vi.fn();
vi.mock("../../server/connectionStore.js", () => ({
  getConnection: (...a) => mockGetConnection(...a),
}));

const mockGetLogStream = vi.fn();
vi.mock("../../server/logStreamStore.js", () => ({
  getLogStream: (...a) => mockGetLogStream(...a),
  setLogStream: vi.fn(),
  clearLogStream: vi.fn(),
}));

const { logStreamRouter } = await import("../../server/routes/logStream.js");

function buildApp() {
  const app = express();
  app.use(express.json());
  app.use("/api/logstream", logStreamRouter);
  return app;
}

// Regression coverage for a real MEDIUM-severity bug: log_min_duration_
// statement/log_line_prefix are instance-wide Postgres settings, and only
// an explicit POST /stop restored them — a plain browser tab close never
// fires one, leaving them changed server-wide (every query logged, a
// disk-fill risk) until a 10-minute idle watchdog eventually notices. The
// fix has QueryLogPanel.jsx send a navigator.sendBeacon("/api/logstream/
// stop") on pagehide/beforeunload, which restores settings immediately on
// an ordinary tab close instead of relying on the watchdog as the only
// backstop. sendBeacon POSTs with no body and a non-JSON content type
// (text/plain), unlike this app's own fetch-based api.post() calls — this
// confirms the route tolerates exactly that shape of request.
describe("POST /api/logstream/stop — tolerates a beacon-style request (no body, non-JSON content-type)", () => {
  beforeEach(() => {
    mockGetConnection.mockReset();
    mockGetLogStream.mockReset();
  });

  it("succeeds with no request body at all, matching what navigator.sendBeacon sends", async () => {
    mockGetConnection.mockReturnValue({ pool: {} });
    mockGetLogStream.mockReturnValue(null); // no active stream — the common "already idle" case
    const res = await request(buildApp()).post("/api/logstream/stop");
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ ok: true, entries: [] });
  });

  it("succeeds when the request arrives with a non-JSON content-type (sendBeacon defaults to text/plain)", async () => {
    mockGetConnection.mockReturnValue({ pool: {} });
    mockGetLogStream.mockReturnValue(null);
    const res = await request(buildApp())
      .post("/api/logstream/stop")
      .set("Content-Type", "text/plain;charset=UTF-8")
      .send("");
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ ok: true, entries: [] });
  });

  it("still returns 409 (not a crash) for a beacon-style request with no active database connection", async () => {
    mockGetConnection.mockReturnValue(undefined);
    const res = await request(buildApp()).post("/api/logstream/stop");
    expect(res.status).toBe(409);
  });
});
