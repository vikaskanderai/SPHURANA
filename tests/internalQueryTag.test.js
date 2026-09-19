import { describe, it, expect } from "vitest";
import { tagInternal, INTERNAL_QUERY_TAG } from "../server/internalQueryTag.js";

describe("tagInternal", () => {
  it("prefixes the SQL with the internal query tag and a space", () => {
    expect(tagInternal("SELECT 1")).toBe("/* sphurana:internal */ SELECT 1");
  });

  it("produces output that itself contains INTERNAL_QUERY_TAG (round-trips with the log-stream echo filter)", () => {
    const tagged = tagInternal("SELECT pg_current_logfile()");
    expect(tagged.includes(INTERNAL_QUERY_TAG)).toBe(true);
  });

  it("does not mutate the tag itself when given an empty string", () => {
    expect(tagInternal("")).toBe("/* sphurana:internal */ ");
  });

  it("preserves multi-line SQL passed through untouched apart from the prefix", () => {
    const sql = "SELECT *\nFROM t\nWHERE id = 1";
    expect(tagInternal(sql)).toBe(`${INTERNAL_QUERY_TAG} ${sql}`);
  });
});
