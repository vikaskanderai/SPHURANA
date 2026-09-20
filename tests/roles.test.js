import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { authenticate, DEVELOPER, APP_ENGINEER, SCREEN_IDS, isDeveloper } from "../server/roles.js";

describe("roles.authenticate", () => {
  const ORIGINAL_ENV = { ...process.env };

  beforeEach(() => {
    process.env.SPHURANA_DEV_PASSWORD = "dev-secret";
    process.env.SPHURANA_APP_PASSWORD = "app-secret";
  });

  afterEach(() => {
    process.env = { ...ORIGINAL_ENV };
  });

  it("resolves the developer account", () => {
    expect(authenticate(DEVELOPER, "dev-secret")).toEqual({ username: DEVELOPER, role: "developer" });
  });

  it("resolves the application engineer account", () => {
    expect(authenticate(APP_ENGINEER, "app-secret")).toEqual({ username: APP_ENGINEER, role: "appEngineer" });
  });

  // The usernames are fixed in code precisely so that "developer" can't come
  // to mean something else in a given deployment.
  it("rejects any username that isn't one of the two fixed accounts", () => {
    for (const name of ["admin", "root", "vikas", "Sphurana", "Sphurana_devs", ""]) {
      expect(authenticate(name, "dev-secret")).toBeNull();
    }
  });

  it("does not let one account's password work for the other", () => {
    expect(authenticate(DEVELOPER, "app-secret")).toBeNull();
    expect(authenticate(APP_ENGINEER, "dev-secret")).toBeNull();
  });

  it("matches the username case-insensitively but returns the canonical spelling", () => {
    expect(authenticate("sphurana_dev", "dev-secret")).toEqual({ username: DEVELOPER, role: "developer" });
    expect(authenticate("SPHURANA_APP", "app-secret")).toEqual({ username: APP_ENGINEER, role: "appEngineer" });
  });

  it("tolerates surrounding whitespace in the username", () => {
    expect(authenticate("  Sphurana_dev  ", "dev-secret")?.username).toBe(DEVELOPER);
  });

  it("rejects a non-string username or password rather than coercing it", () => {
    expect(authenticate(["Sphurana_dev"], "dev-secret")).toBeNull();
    expect(authenticate(DEVELOPER, { toString: () => "dev-secret" })).toBeNull();
    expect(authenticate(undefined, undefined)).toBeNull();
  });

  // Guards a real failure mode: if the password variable were missing, a
  // plain `password !== expected` comparison against undefined would let any
  // non-empty guess through.
  it("refuses to authenticate when the account's password variable is unset", () => {
    delete process.env.SPHURANA_DEV_PASSWORD;
    expect(authenticate(DEVELOPER, "anything")).toBeNull();
    expect(authenticate(DEVELOPER, undefined)).toBeNull();
  });

  it("isDeveloper only accepts the developer role", () => {
    expect(isDeveloper("developer")).toBe(true);
    expect(isDeveloper("appEngineer")).toBe(false);
    expect(isDeveloper(undefined)).toBe(false);
  });

  it("the screen catalog covers every screen the app gates on", () => {
    expect(SCREEN_IDS).toEqual(["activity", "querylog", "scriptgen", "diff"]);
  });
});
