import { describe, it, expect, beforeEach } from "vitest";
import { targetKeyFor, claimTarget, releaseTarget, activeSessionCount, _resetForTests } from "../server/logStreamTargets.js";

describe("targetKeyFor", () => {
  it("stringifies a bigint-as-string system_identifier as-is, without parsing it to a Number", () => {
    // A real system_identifier can exceed Number.MAX_SAFE_INTEGER — parsing
    // it would risk two different clusters colliding on the same key.
    expect(targetKeyFor("7123456789012345678")).toBe("7123456789012345678");
  });

  it("coerces a non-string input to string the same way", () => {
    expect(targetKeyFor(12345)).toBe("12345");
  });
});

describe("claimTarget / releaseTarget", () => {
  const KEY = "target-1";
  beforeEach(() => _resetForTests());

  it("the first claimant gets isFirst:true and its own reading becomes the recorded original", () => {
    const result = claimTarget(KEY, "sess-A", { log_min_duration_statement: "250", log_line_prefix: "custom" });
    expect(result).toEqual({ isFirst: true, original: { log_min_duration_statement: "250", log_line_prefix: "custom" } });
  });

  it("a second claimant on the same target gets isFirst:false and the FIRST claimant's original, not its own", () => {
    claimTarget(KEY, "sess-A", { log_min_duration_statement: "250", log_line_prefix: "custom" });
    const result = claimTarget(KEY, "sess-B", { log_min_duration_statement: "0", log_line_prefix: "sphurana" });
    expect(result).toEqual({ isFirst: false, original: { log_min_duration_statement: "250", log_line_prefix: "custom" } });
  });

  it("claiming the same target twice under the same sessionId is idempotent (still just one entry in the set)", () => {
    claimTarget(KEY, "sess-A", { log_min_duration_statement: "250", log_line_prefix: "custom" });
    claimTarget(KEY, "sess-A", { log_min_duration_statement: "999", log_line_prefix: "ignored" });
    expect(activeSessionCount(KEY)).toBe(1);
  });

  it("releasing while other sessions remain reports isLast:false and no original to restore", () => {
    claimTarget(KEY, "sess-A", { log_min_duration_statement: "250", log_line_prefix: "custom" });
    claimTarget(KEY, "sess-B", { log_min_duration_statement: "0", log_line_prefix: "sphurana" });
    const result = releaseTarget(KEY, "sess-A");
    expect(result).toEqual({ isLast: false, original: null });
    expect(activeSessionCount(KEY)).toBe(1);
  });

  it("releasing the last remaining session reports isLast:true with the true original, and clears the entry", () => {
    claimTarget(KEY, "sess-A", { log_min_duration_statement: "250", log_line_prefix: "custom" });
    claimTarget(KEY, "sess-B", { log_min_duration_statement: "0", log_line_prefix: "sphurana" });
    releaseTarget(KEY, "sess-A");
    const result = releaseTarget(KEY, "sess-B");
    expect(result).toEqual({ isLast: true, original: { log_min_duration_statement: "250", log_line_prefix: "custom" } });
    expect(activeSessionCount(KEY)).toBe(0);
  });

  it("releasing a sessionId that was never claimed is a safe no-op reported as isLast:true with no baseline", () => {
    expect(releaseTarget(KEY, "ghost-session")).toEqual({ isLast: true, original: null });
  });

  it("releasing a sessionId that isn't in an existing entry doesn't remove other sessions from it", () => {
    claimTarget(KEY, "sess-A", { log_min_duration_statement: "250", log_line_prefix: "custom" });
    const result = releaseTarget(KEY, "never-claimed");
    expect(result).toEqual({ isLast: false, original: null });
    expect(activeSessionCount(KEY)).toBe(1);
  });

  it("two different target keys are tracked completely independently", () => {
    claimTarget("target-A", "sess-1", { log_min_duration_statement: "250", log_line_prefix: "a" });
    claimTarget("target-B", "sess-2", { log_min_duration_statement: "500", log_line_prefix: "b" });
    expect(activeSessionCount("target-A")).toBe(1);
    expect(activeSessionCount("target-B")).toBe(1);
    releaseTarget("target-A", "sess-1");
    expect(activeSessionCount("target-A")).toBe(0);
    expect(activeSessionCount("target-B")).toBe(1); // untouched
  });
});

describe("activeSessionCount", () => {
  beforeEach(() => _resetForTests());

  it("returns 0 for a target nothing has claimed", () => {
    expect(activeSessionCount("never-claimed")).toBe(0);
  });
});
