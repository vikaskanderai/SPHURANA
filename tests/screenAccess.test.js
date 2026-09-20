import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// Each case gets its own config file, since the module reads the path once at
// import time and caches what it finds.
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sphurana-access-"));
const CONFIG_PATH = path.join(dir, "access.json");
process.env.SPHURANA_ACCESS_CONFIG = CONFIG_PATH;

const {
  loadAccessConfig, setAppScreens, screensForRole, roleCanSeeScreen, _resetForTests,
} = await import("../server/screenAccess.js");

function writeRaw(contents) {
  fs.writeFileSync(CONFIG_PATH, contents, "utf8");
  _resetForTests();
}

describe("screenAccess", () => {
  beforeEach(() => {
    fs.rmSync(CONFIG_PATH, { force: true });
    _resetForTests();
  });

  afterEach(() => vi.restoreAllMocks());

  // Deny by default: "only configured screens are visible", taken literally.
  // Seeding anything as on would mean a fresh install granting access nobody
  // chose — and the first of these screens can terminate live backends.
  it("starts with no screens granted to the application engineer", () => {
    expect(loadAccessConfig().appScreens).toEqual([]);
    expect(screensForRole("appEngineer")).toEqual([]);
  });

  it("gives the developer every screen regardless of what's stored", () => {
    setAppScreens([]);
    expect(screensForRole("developer")).toEqual(["activity", "querylog", "scriptgen", "diff"]);
  });

  it("persists a saved selection to disk and reads it back on a cold start", () => {
    setAppScreens(["activity", "diff"]);
    _resetForTests(); // simulate a restart: drop the in-memory cache
    expect(loadAccessConfig().appScreens).toEqual(["activity", "diff"]);
  });

  it("normalizes a saved selection to catalog order, so storage order can't vary", () => {
    expect(setAppScreens(["diff", "activity"])).toEqual(["activity", "diff"]);
  });

  it("silently drops ids that aren't real screens rather than storing them", () => {
    expect(setAppScreens(["activity", "wat", "../../etc/passwd"])).toEqual(["activity"]);
  });

  it("de-duplicates repeated ids", () => {
    expect(setAppScreens(["diff", "diff", "diff"])).toEqual(["diff"]);
  });

  describe("a broken config file fails closed, not open", () => {
    it("falls back to no access when the file is malformed JSON", () => {
      writeRaw("{ not json at all");
      expect(screensForRole("appEngineer")).toEqual([]);
    });

    it("falls back to no access when appScreens is the wrong shape", () => {
      writeRaw(JSON.stringify({ appScreens: "everything" }));
      expect(screensForRole("appEngineer")).toEqual([]);
    });

    it("ignores unknown screens left behind by an older or newer version", () => {
      writeRaw(JSON.stringify({ appScreens: ["activity", "screen-removed-in-a-later-version"] }));
      expect(screensForRole("appEngineer")).toEqual(["activity"]);
    });

    it("a missing file is simply first-run, not an error", () => {
      expect(fs.existsSync(CONFIG_PATH)).toBe(false);
      expect(() => screensForRole("appEngineer")).not.toThrow();
    });
  });

  // An interrupted write must not leave a truncated file that the next
  // startup would read as "no screens configured" — a silent lockout.
  it("writes atomically, leaving no partial file behind on a failed rename", () => {
    setAppScreens(["activity", "scriptgen"]);
    vi.spyOn(fs, "renameSync").mockImplementation(() => { throw new Error("disk full"); });

    expect(() => setAppScreens(["diff"])).toThrow(/disk full/);
    vi.restoreAllMocks();

    _resetForTests();
    // The previously saved config is still intact and readable.
    expect(loadAccessConfig().appScreens).toEqual(["activity", "scriptgen"]);
    expect(fs.readdirSync(dir).filter(f => f.endsWith(".tmp"))).not.toContain(path.basename(CONFIG_PATH));
  });

  it("roleCanSeeScreen reflects the stored config for the app engineer", () => {
    setAppScreens(["activity"]);
    expect(roleCanSeeScreen("appEngineer", "activity")).toBe(true);
    expect(roleCanSeeScreen("appEngineer", "querylog")).toBe(false);
    expect(roleCanSeeScreen("developer", "querylog")).toBe(true);
  });

  it("hands back copies, so a caller mutating the result can't rewrite the config", () => {
    setAppScreens(["activity"]);
    screensForRole("appEngineer").push("diff");
    expect(screensForRole("appEngineer")).toEqual(["activity"]);
  });
});
