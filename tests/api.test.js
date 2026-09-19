import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { api } from "../src/lib/api.js";

describe("api.get / api.post (fetch wrapper)", () => {
  let fetchMock;

  beforeEach(() => {
    fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
  });

  afterEach(() => vi.unstubAllGlobals());

  it("GET issues a request to /api<path> with no body and no Content-Type header", async () => {
    fetchMock.mockResolvedValue({ ok: true, json: async () => ({ status: "active" }) });
    const data = await api.get("/logstream/status");
    expect(fetchMock).toHaveBeenCalledWith("/api/logstream/status", {
      method: "GET", headers: undefined, body: undefined,
    });
    expect(data).toEqual({ status: "active" });
  });

  it("POST sends a JSON-stringified body with a Content-Type header", async () => {
    fetchMock.mockResolvedValue({ ok: true, json: async () => ({ ok: true }) });
    await api.post("/db/connect", { host: "localhost", port: 5432 });
    expect(fetchMock).toHaveBeenCalledWith("/api/db/connect", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ host: "localhost", port: 5432 }),
    });
  });

  it("throws the server's error message when the response is not ok", async () => {
    fetchMock.mockResolvedValue({ ok: false, status: 401, json: async () => ({ error: "Not signed in." }) });
    await expect(api.get("/db/status")).rejects.toThrow("Not signed in.");
  });

  it("falls back to a generic 'Request failed (status)' message when the error body isn't valid JSON", async () => {
    fetchMock.mockResolvedValue({
      ok: false, status: 502,
      json: async () => { throw new SyntaxError("Unexpected token < in JSON"); },
    });
    await expect(api.get("/db/status")).rejects.toThrow("Request failed (502)");
  });

  it("falls back to a generic message when the error body is valid JSON but has no 'error' field", async () => {
    fetchMock.mockResolvedValue({ ok: false, status: 500, json: async () => ({}) });
    await expect(api.get("/db/status")).rejects.toThrow("Request failed (500)");
  });

  it("does not throw for a successful response whose body fails to parse as JSON (falls back to {})", async () => {
    fetchMock.mockResolvedValue({ ok: true, json: async () => { throw new SyntaxError("empty body"); } });
    await expect(api.get("/auth/logout")).resolves.toEqual({});
  });
});
