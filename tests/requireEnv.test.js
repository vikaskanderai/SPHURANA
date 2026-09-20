import { describe, it, expect, vi, afterEach } from "vitest";
import { getMissingRequiredEnvVars, requireEnvOrExit, REQUIRED_ENV_VARS } from "../server/requireEnv.js";
import { boundedInt, envNumberProblems, _resetForTests as resetEnvNumbers } from "../server/envNumbers.js";

describe("getMissingRequiredEnvVars", () => {
  it("returns an empty array when every required var is set", () => {
    expect(getMissingRequiredEnvVars({
      SESSION_SECRET: "x", SPHURANA_DEV_PASSWORD: "dpw", SPHURANA_APP_PASSWORD: "apw",
    })).toEqual([]);
  });

  it("lists each missing var by name", () => {
    expect(getMissingRequiredEnvVars({ SESSION_SECRET: "x" })).toEqual(
      expect.arrayContaining(["SPHURANA_DEV_PASSWORD", "SPHURANA_APP_PASSWORD"])
    );
  });

  it("treats an empty string the same as unset (falls through the .env parser as empty)", () => {
    expect(getMissingRequiredEnvVars({ SESSION_SECRET: "", SPHURANA_DEV_PASSWORD: "dpw", SPHURANA_APP_PASSWORD: "apw" }))
      .toEqual(["SESSION_SECRET"]);
  });

  it("reports all three when the env object is completely empty", () => {
    expect(getMissingRequiredEnvVars({})).toEqual(REQUIRED_ENV_VARS);
  });
});

describe("requireEnvOrExit", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("does not exit or log when everything required is present", () => {
    const exitSpy = vi.spyOn(process, "exit").mockImplementation(() => {});
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    requireEnvOrExit({ SESSION_SECRET: "x", SPHURANA_DEV_PASSWORD: "dpw", SPHURANA_APP_PASSWORD: "apw" });
    expect(exitSpy).not.toHaveBeenCalled();
    expect(errorSpy).not.toHaveBeenCalled();
  });

  it("logs which vars are missing and exits(1) rather than silently falling back to a weak default", () => {
    const exitSpy = vi.spyOn(process, "exit").mockImplementation(() => {});
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    requireEnvOrExit({ SESSION_SECRET: "x" }); // dev/app passwords missing
    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining("SPHURANA_DEV_PASSWORD"));
    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining("SPHURANA_APP_PASSWORD"));
  });
});

// The optional numeric settings (caps, ports) are parsed where they're used,
// which happens at import time — before this check runs — so they can't
// throw there without producing a stack trace instead of a message. They
// fall back to their defaults and record the problem for reporting here.
//
// Reporting is the whole point. Quietly discarding a deployer's setting is
// how "I configured it and nothing changed" turns into an afternoon of
// debugging: the original `Number(x) || default` silently ignored an
// explicit 0 with no signal anywhere that it had.
describe("requireEnvOrExit — invalid numeric settings", () => {
  const VALID = { SESSION_SECRET: "x", SPHURANA_DEV_PASSWORD: "d", SPHURANA_APP_PASSWORD: "a" };

  afterEach(() => {
    resetEnvNumbers();
    vi.restoreAllMocks();
  });

  it("refuses to start rather than carrying on with the default", () => {
    resetEnvNumbers();
    boundedInt("0", { name: "SPHURANA_MAX_SESSIONS", min: 1, max: 1000, fallback: 10 });
    const exitSpy = vi.spyOn(process, "exit").mockImplementation(() => {});
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    requireEnvOrExit(VALID);

    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining("SPHURANA_MAX_SESSIONS"));
  });

  it("names the offending variable and the value it rejected, not just 'invalid config'", () => {
    resetEnvNumbers();
    boundedInt("2.5", { name: "SPHURANA_MAX_SESSIONS", min: 1, max: 1000, fallback: 10 });
    vi.spyOn(process, "exit").mockImplementation(() => {});
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    requireEnvOrExit(VALID);

    const message = errorSpy.mock.calls.flat().join("\n");
    expect(message).toMatch(/SPHURANA_MAX_SESSIONS/);
    expect(message).toMatch(/2\.5/);
    expect(message).toMatch(/whole number/);
  });

  it("reports every bad setting at once, not just the first", () => {
    resetEnvNumbers();
    boundedInt("0", { name: "SPHURANA_MAX_SESSIONS", min: 1, max: 1000, fallback: 10 });
    boundedInt("-3", { name: "SPHURANA_MAX_BACKENDS", min: 1, max: 10000, fallback: 40 });
    vi.spyOn(process, "exit").mockImplementation(() => {});
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    requireEnvOrExit(VALID);

    const message = errorSpy.mock.calls.flat().join("\n");
    expect(message).toMatch(/SPHURANA_MAX_SESSIONS/);
    expect(message).toMatch(/SPHURANA_MAX_BACKENDS/);
  });

  it("catches a bad PORT, which is only read when the port helpers are called", () => {
    // The caps record their problem at import time; the ports are read fresh
    // on every call, so requireEnvOrExit has to probe them or a bad PORT
    // slips through to a RangeError out of app.listen().
    resetEnvNumbers();
    const original = process.env.PORT;
    process.env.PORT = "70000";
    vi.spyOn(process, "exit").mockImplementation(() => {});
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    requireEnvOrExit(VALID);

    expect(errorSpy.mock.calls.flat().join("\n")).toMatch(/PORT must be between 1 and 65535/);
    if (original === undefined) delete process.env.PORT; else process.env.PORT = original;
  });

  it("stays silent when every numeric setting is valid", () => {
    resetEnvNumbers();
    boundedInt("5", { name: "SPHURANA_MAX_SESSIONS", min: 1, max: 1000, fallback: 10 });
    expect(envNumberProblems()).toEqual([]);
    const exitSpy = vi.spyOn(process, "exit").mockImplementation(() => {});
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    requireEnvOrExit(VALID);

    expect(exitSpy).not.toHaveBeenCalled();
    expect(errorSpy).not.toHaveBeenCalled();
  });
});
