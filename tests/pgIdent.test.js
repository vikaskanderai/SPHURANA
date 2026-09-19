import { describe, it, expect } from "vitest";
import { quoteIdent, qualifiedName } from "../server/pgIdent.js";

describe("quoteIdent", () => {
  it("wraps a plain identifier in double quotes", () => {
    expect(quoteIdent("accounts")).toBe('"accounts"');
  });

  it("doubles an embedded double quote, matching Postgres's own escaping rule", () => {
    expect(quoteIdent('weird"name')).toBe('"weird""name"');
  });

  it("doubles multiple embedded double quotes", () => {
    expect(quoteIdent('a"b"c')).toBe('"a""b""c"');
  });

  it("leaves other special characters (spaces, mixed case) untouched — they don't need escaping inside quotes", () => {
    expect(quoteIdent("Mixed Case Name")).toBe('"Mixed Case Name"');
  });

  it("coerces a non-string input to string before quoting", () => {
    expect(quoteIdent(123)).toBe('"123"');
  });
});

describe("qualifiedName", () => {
  it("quotes both schema and name and joins them with a dot", () => {
    expect(qualifiedName("public", "accounts")).toBe('"public"."accounts"');
  });

  it("quotes each part independently when either contains a double quote", () => {
    expect(qualifiedName('sch"ema', 'na"me')).toBe('"sch""ema"."na""me"');
  });
});
