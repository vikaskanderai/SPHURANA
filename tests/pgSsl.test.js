import { describe, it, expect, vi } from "vitest";
import { sslOptionFor, connectWithSslMode } from "../server/pgSsl.js";

describe("sslOptionFor", () => {
  it("returns { rejectUnauthorized: false } for 'require'", () => {
    expect(sslOptionFor("require")).toEqual({ rejectUnauthorized: false });
  });

  it("returns { rejectUnauthorized: true } for 'verify-full'", () => {
    expect(sslOptionFor("verify-full")).toEqual({ rejectUnauthorized: true });
  });

  it("returns false for 'disable'", () => {
    expect(sslOptionFor("disable")).toBe(false);
  });

  it("returns { rejectUnauthorized: false } for 'prefer' — the first candidate connectWithSslMode tries before falling back", () => {
    expect(sslOptionFor("prefer")).toEqual({ rejectUnauthorized: false });
  });

  it("returns false for undefined (default sslMode)", () => {
    expect(sslOptionFor(undefined)).toBe(false);
  });

  it("returns false for an unrecognized string instead of throwing", () => {
    expect(sslOptionFor("bogus-mode")).toBe(false);
  });

  it("returns false for null", () => {
    expect(sslOptionFor(null)).toBe(false);
  });
});

// pg itself has no "try SSL, fall back to plaintext" negotiation — confirmed
// by reading node_modules/pg/lib/connection.js directly: the instant a
// server replies 'N' to the SSL request, pg ends the stream and throws
// "The server does not support SSL connections" rather than retrying in the
// clear. connectWithSslMode exists specifically to fill that gap for
// "prefer" mode, using pg's own error text to decide whether a plaintext
// retry is warranted.
describe("connectWithSslMode", () => {
  it("prefer: retries with ssl:false when the server doesn't support SSL, and succeeds", async () => {
    const tryConnect = vi.fn()
      .mockRejectedValueOnce(new Error("The server does not support SSL connections"))
      .mockResolvedValueOnce("connected-plaintext");

    const result = await connectWithSslMode("prefer", tryConnect);

    expect(result).toBe("connected-plaintext");
    expect(tryConnect).toHaveBeenNthCalledWith(1, { rejectUnauthorized: false });
    expect(tryConnect).toHaveBeenNthCalledWith(2, false);
    expect(tryConnect).toHaveBeenCalledTimes(2);
  });

  it("prefer: does not retry (and does not mask the error) for a failure unrelated to SSL support", async () => {
    const tryConnect = vi.fn().mockRejectedValue(new Error('password authentication failed for user "x"'));

    await expect(connectWithSslMode("prefer", tryConnect)).rejects.toThrow(/password authentication failed/);
    expect(tryConnect).toHaveBeenCalledTimes(1);
  });

  it("require: makes exactly one attempt and does not retry even on an SSL-unsupported error", async () => {
    const tryConnect = vi.fn().mockRejectedValue(new Error("The server does not support SSL connections"));

    await expect(connectWithSslMode("require", tryConnect)).rejects.toThrow(/does not support SSL/);
    expect(tryConnect).toHaveBeenCalledTimes(1);
    expect(tryConnect).toHaveBeenCalledWith({ rejectUnauthorized: false });
  });

  it("verify-full: attempts with real certificate verification requested", async () => {
    const tryConnect = vi.fn().mockResolvedValue("ok");
    await connectWithSslMode("verify-full", tryConnect);
    expect(tryConnect).toHaveBeenCalledWith({ rejectUnauthorized: true });
  });

  it("disable: never attempts encryption", async () => {
    const tryConnect = vi.fn().mockResolvedValue("ok");
    await connectWithSslMode("disable", tryConnect);
    expect(tryConnect).toHaveBeenCalledWith(false);
  });

  it("resolves with whatever tryConnect returns on success", async () => {
    const tryConnect = vi.fn().mockResolvedValue({ pool: "the-pool" });
    const result = await connectWithSslMode("require", tryConnect);
    expect(result).toEqual({ pool: "the-pool" });
  });

  // Regression coverage for a real bug: the SSL-unsupported check used to be
  // an exact `===` match against pg's literal error text, which would
  // silently stop working (treating a real SSL-unsupported server as just
  // "some other error" and never retrying in the clear) the moment that
  // wording changed even slightly — different casing, extra punctuation, or
  // pg wrapping it with more context.
  describe("SSL-unsupported detection is resilient to minor wording differences", () => {
    it("still retries when the error message differs only in casing", async () => {
      const tryConnect = vi.fn()
        .mockRejectedValueOnce(new Error("THE SERVER DOES NOT SUPPORT SSL CONNECTIONS"))
        .mockResolvedValueOnce("connected-plaintext");
      const result = await connectWithSslMode("prefer", tryConnect);
      expect(result).toBe("connected-plaintext");
      expect(tryConnect).toHaveBeenCalledTimes(2);
    });

    it("still retries when pg's message is wrapped with extra surrounding context", async () => {
      const tryConnect = vi.fn()
        .mockRejectedValueOnce(new Error("Connection error: The server does not support SSL connections (after 1 attempt)"))
        .mockResolvedValueOnce("connected-plaintext");
      const result = await connectWithSslMode("prefer", tryConnect);
      expect(result).toBe("connected-plaintext");
      expect(tryConnect).toHaveBeenCalledTimes(2);
    });

    it("does not match on an error with no message at all", async () => {
      const tryConnect = vi.fn().mockRejectedValue(Object.assign(new Error(), { message: undefined }));
      await expect(connectWithSslMode("prefer", tryConnect)).rejects.toBeTruthy();
      expect(tryConnect).toHaveBeenCalledTimes(1);
    });

    it("still does not retry an unrelated error just because it contains the word 'SSL'", async () => {
      const tryConnect = vi.fn().mockRejectedValue(new Error("SSL certificate verification failed"));
      await expect(connectWithSslMode("prefer", tryConnect)).rejects.toThrow(/certificate verification failed/);
      expect(tryConnect).toHaveBeenCalledTimes(1);
    });
  });
});

// A version guard for the assumption connectWithSslMode's error matching
// relies on: that installed `pg` still throws this exact wording when a
// server rejects SSL. The regex above is intentionally looser than an exact
// match so small wording drift doesn't silently break the retry — but if pg
// ever changes this text more substantially, this test fails loudly here
// instead of the retry silently stopping working in production.
describe("SSL-unsupported error text still matches installed pg's actual source", () => {
  it("pg/lib/connection.js still throws the wording our regex is built to match", async () => {
    const fs = await import("node:fs");
    const path = await import("node:path");
    const require = await import("node:module").then(m => m.createRequire(import.meta.url));
    const connectionPath = path.join(path.dirname(require.resolve("pg/package.json")), "lib", "connection.js");
    const source = fs.readFileSync(connectionPath, "utf8");
    expect(source).toContain("does not support SSL connections");
  });
});
