import { describe, it, expect, afterEach, beforeEach } from "vitest";

// apiPort()/webPort() are read fresh from process.env on every call (no
// module-load-time caching), so Vite's proxy target and the server's listen
// port can't drift apart.
const { webPort, apiPort } = await import("../devPorts.js");
const { envNumberProblems, _resetForTests } = await import("../server/envNumbers.js");

const ORIGINAL_ENV = { ...process.env };

describe("devPorts", () => {
  beforeEach(() => {
    delete process.env.PORT;
    delete process.env.API_PORT;
    _resetForTests();
  });

  afterEach(() => {
    process.env = { ...ORIGINAL_ENV };
    _resetForTests();
  });

  it("defaults to 5173/4000 with nothing configured", () => {
    expect(webPort()).toBe(5173);
    expect(apiPort()).toBe(4000);
    expect(envNumberProblems()).toEqual([]);
  });

  it("derives apiPort as PORT+1000 when PORT is set, ignoring API_PORT entirely", () => {
    process.env.PORT = "6000";
    process.env.API_PORT = "9999"; // must be ignored — see the code comment on why
    expect(apiPort()).toBe(7000);
  });

  it("honours API_PORT when PORT is unset", () => {
    process.env.API_PORT = "4321";
    expect(apiPort()).toBe(4321);
  });

  // Regression coverage for a reproduced startup crash: PORT + 1000 was never
  // checked against the 65535 ceiling, so any PORT in the top 1000 of the
  // valid range produced a number that isn't a port at all. Node rejected it
  // at listen() with a RangeError far from the setting that caused it.
  describe("a PORT near the top of the range no longer overflows apiPort", () => {
    it("PORT=65000 derives downward instead of producing 66000", () => {
      process.env.PORT = "65000";
      expect(apiPort()).toBe(64000);
    });

    it("64535 is the last value that can still offset upward", () => {
      process.env.PORT = "64535";
      expect(apiPort()).toBe(65535); // exactly the ceiling — still valid
      process.env.PORT = "64536";
      expect(apiPort()).toBe(63536); // one more and it flips to deriving downward
    });

    it("stays within the valid TCP range across the whole span of valid PORTs", () => {
      for (const p of [1, 80, 1024, 5173, 30000, 60000, 64535, 64536, 65000, 65535]) {
        process.env.PORT = String(p);
        const derived = apiPort();
        expect(Number.isInteger(derived)).toBe(true);
        expect(derived).toBeGreaterThanOrEqual(1);
        expect(derived).toBeLessThanOrEqual(65535);
        expect(derived).not.toBe(p); // and never collides with the web port
      }
    });

    it("the derived port is actually listenable, not merely in range", async () => {
      process.env.PORT = "65000";
      const express = (await import("express")).default;
      const server = express().listen(apiPort());
      expect(server.listening).toBe(true);
      await new Promise(r => server.close(r));
    });
  });

  describe("an unusable PORT falls back to the defaults and is reported", () => {
    it("a non-numeric PORT no longer yields NaN", () => {
      process.env.PORT = "garbage";
      expect(webPort()).toBe(5173);
      expect(apiPort()).toBe(4000);
      expect(Number.isNaN(apiPort())).toBe(false);
      expect(envNumberProblems().join()).toMatch(/PORT must be a number/);
    });

    it("a negative PORT is rejected rather than passed through", () => {
      process.env.PORT = "-1";
      expect(webPort()).toBe(5173);
      expect(apiPort()).toBe(4000);
      expect(envNumberProblems().join()).toMatch(/PORT must be between 1 and 65535/);
    });

    it("a PORT above the ceiling is rejected", () => {
      process.env.PORT = "70000";
      expect(webPort()).toBe(5173);
      expect(envNumberProblems().join()).toMatch(/must be between 1 and 65535 \(got 70000\)/);
    });

    it("a fractional PORT is rejected", () => {
      process.env.PORT = "5173.5";
      expect(webPort()).toBe(5173);
      expect(envNumberProblems().join()).toMatch(/whole number, not a fraction/);
    });

    it("an invalid API_PORT is reported too", () => {
      process.env.API_PORT = "0";
      expect(apiPort()).toBe(4000);
      expect(envNumberProblems().join()).toMatch(/API_PORT must be between 1 and 65535 \(got 0\)/);
    });

    it("the fallback ports are themselves listenable, so a bad value degrades rather than breaking startup", async () => {
      process.env.PORT = "garbage";
      const net = await import("node:net");
      const port = apiPort();

      // What this guards is that the fallback is a value Node's listen() will
      // ACCEPT. A NaN, fractional or out-of-range port throws
      // ERR_SOCKET_BAD_PORT synchronously, and that is the regression here.
      //
      // Whether the port is free is a different question, and not this test's
      // business: EADDRINUSE proves the value was accepted and only the
      // address was busy, so it counts as a pass. An earlier version of this
      // test asserted `expect(() => listen(apiPort())).not.toThrow()`, which
      // could never fail for the intended reason (listen reports EADDRINUSE
      // asynchronously, never by throwing) and leaked a listening socket on
      // the real default port for the rest of the run - so the whole suite
      // failed on any machine that happened to be using port 4000.
      const server = net.createServer();
      const outcome = await new Promise(resolve => {
        server.once("error", err => resolve(err.code));
        server.once("listening", () => resolve("listening"));
        try {
          server.listen(port, "127.0.0.1");
        } catch (err) {
          resolve(`threw:${err.code}`);
        }
      });
      await new Promise(resolve => server.close(resolve));

      expect(["listening", "EADDRINUSE"]).toContain(outcome);
    });
  });
});
