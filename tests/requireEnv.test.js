import { describe, it, expect, vi, afterEach } from "vitest";
import { getMissingRequiredEnvVars, requireEnvOrExit, REQUIRED_ENV_VARS } from "../server/requireEnv.js";

describe("getMissingRequiredEnvVars", () => {
  it("returns an empty array when every required var is set", () => {
    expect(getMissingRequiredEnvVars({
      SESSION_SECRET: "x", SPHURANA_USER: "admin", SPHURANA_PASSWORD: "pw",
    })).toEqual([]);
  });

  it("lists each missing var by name", () => {
    expect(getMissingRequiredEnvVars({ SESSION_SECRET: "x" })).toEqual(
      expect.arrayContaining(["SPHURANA_USER", "SPHURANA_PASSWORD"])
    );
  });

  it("treats an empty string the same as unset (falls through the .env parser as empty)", () => {
    expect(getMissingRequiredEnvVars({ SESSION_SECRET: "", SPHURANA_USER: "admin", SPHURANA_PASSWORD: "pw" }))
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
    requireEnvOrExit({ SESSION_SECRET: "x", SPHURANA_USER: "admin", SPHURANA_PASSWORD: "pw" });
    expect(exitSpy).not.toHaveBeenCalled();
    expect(errorSpy).not.toHaveBeenCalled();
  });

  it("logs which vars are missing and exits(1) rather than silently falling back to a weak default", () => {
    const exitSpy = vi.spyOn(process, "exit").mockImplementation(() => {});
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    requireEnvOrExit({ SESSION_SECRET: "x" }); // SPHURANA_USER/PASSWORD missing
    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining("SPHURANA_USER"));
    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining("SPHURANA_PASSWORD"));
  });
});
