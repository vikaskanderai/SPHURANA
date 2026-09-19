import { describe, it, expect, vi } from "vitest";
import { EventEmitter } from "node:events";
import { guardPoolErrors, guardClientErrors } from "../server/pgErrorGuard.js";

// Node's own EventEmitter contract: emitting 'error' with zero listeners
// throws it synchronously and uncaught. This is exactly what crashed the
// real backend process — reproduced directly against a real Postgres
// connection: terminating one of Sphurana's own pooled backends (an
// ordinary Activity Monitor action, not malformed input) took down the
// entire Node process. These tests use a plain EventEmitter to demonstrate
// the actual mechanism pg.Pool/pg.Client rely on, not a mocked approximation.
describe("guardPoolErrors / guardClientErrors", () => {
  it("demonstrates the underlying crash: an EventEmitter with no 'error' listener throws on emit('error', ...)", () => {
    const raw = new EventEmitter();
    expect(() => raw.emit("error", new Error("terminating connection due to administrator command"))).toThrow(
      "terminating connection due to administrator command"
    );
  });

  it("guardPoolErrors attaches a listener that prevents the throw", () => {
    const pool = new EventEmitter();
    guardPoolErrors(pool, "test-pool");
    expect(() => pool.emit("error", new Error("terminating connection due to administrator command"))).not.toThrow();
  });

  it("guardClientErrors attaches a listener that prevents the throw", () => {
    const client = new EventEmitter();
    guardClientErrors(client, "test-client");
    expect(() => client.emit("error", new Error("connection terminated unexpectedly"))).not.toThrow();
  });

  it("guardPoolErrors returns the same pool instance it was given (chainable)", () => {
    const pool = new EventEmitter();
    expect(guardPoolErrors(pool, "label")).toBe(pool);
  });

  it("guardPoolErrors logs the error's message with its label instead of silently swallowing it", () => {
    const pool = new EventEmitter();
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    guardPoolErrors(pool, "my-label");
    pool.emit("error", new Error("boom"));
    expect(spy).toHaveBeenCalledWith(expect.stringContaining("my-label"));
    expect(spy).toHaveBeenCalledWith(expect.stringContaining("boom"));
    spy.mockRestore();
  });

  it("guardClientErrors logs the error's message with its label", () => {
    const client = new EventEmitter();
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    guardClientErrors(client, "client-label");
    client.emit("error", new Error("kaboom"));
    expect(spy).toHaveBeenCalledWith(expect.stringContaining("client-label"));
    expect(spy).toHaveBeenCalledWith(expect.stringContaining("kaboom"));
    spy.mockRestore();
  });

  it("a pool with the guard survives repeated errors without crashing", () => {
    const pool = new EventEmitter();
    vi.spyOn(console, "error").mockImplementation(() => {});
    guardPoolErrors(pool, "repeat");
    for (let i = 0; i < 5; i++) {
      expect(() => pool.emit("error", new Error(`error ${i}`))).not.toThrow();
    }
    vi.restoreAllMocks();
  });
});
