import { describe, it, expect } from "vitest";
import { stripPgDumpNoise, TYPE_ORDER } from "../server/routes/schema.js";

const SAMPLE_PG_DUMP = `--
-- PostgreSQL database dump
--

\\restrict abc123def456

SET statement_timeout = 0;
SET lock_timeout = 0;
SELECT pg_catalog.set_config('search_path', '', false);

CREATE TABLE public.accounts (
    id bigint NOT NULL,
    name text NOT NULL
);

\\unrestrict abc123def456
`;

describe("stripPgDumpNoise", () => {
  it("removes header comments, SET statements, search_path setup, and \\\\restrict/\\\\unrestrict wrappers", () => {
    const result = stripPgDumpNoise(SAMPLE_PG_DUMP);
    expect(result).toBe("CREATE TABLE public.accounts (\n    id bigint NOT NULL,\n    name text NOT NULL\n);");
  });

  it("drops blank lines", () => {
    expect(stripPgDumpNoise("CREATE TABLE t (id int);\n\n\n")).toBe("CREATE TABLE t (id int);");
  });

  it("trims leading/trailing whitespace from the final result", () => {
    expect(stripPgDumpNoise("\n\n  \nCREATE TABLE t (id int);\n\n")).toBe("CREATE TABLE t (id int);");
  });

  it("returns an empty string when the input is entirely noise", () => {
    expect(stripPgDumpNoise("-- comment\nSET x = 1;\n\\restrict foo\n")).toBe("");
  });

  it("does not strip a line that merely contains '--' mid-line (e.g. inside a default expression), only lines that start with it", () => {
    const input = "CREATE TABLE t (\n    note text DEFAULT 'a--b'\n);";
    expect(stripPgDumpNoise(input)).toBe(input);
  });

  // Regression coverage for a real bug: matching only the exact-case literal
  // "SET " meant a future pg_dump/wrapper emitting different casing would
  // silently stop being stripped. The match is now case-insensitive so it
  // doesn't depend on that assumption holding forever.
  it("strips a SET line regardless of casing", () => {
    expect(stripPgDumpNoise("set search_path = public;")).toBe("");
    expect(stripPgDumpNoise("Set statement_timeout = 0;")).toBe("");
    expect(stripPgDumpNoise("SeT lock_timeout = 0;")).toBe("");
  });
});

describe("TYPE_ORDER (DDL generation ordering)", () => {
  it("orders type before table before index before view before function before procedure", () => {
    expect(TYPE_ORDER).toEqual({ type: 0, table: 1, index: 2, view: 3, function: 4, procedure: 5 });
  });

  it("sorts a mixed object list into the documented dependency-safe order", () => {
    const objects = [
      { type: "procedure", name: "p1" },
      { type: "function", name: "f1" },
      { type: "view", name: "v1" },
      { type: "index", name: "i1" },
      { type: "table", name: "t1" },
      { type: "type", name: "ty1" },
    ];
    const sorted = [...objects].sort((a, b) => (TYPE_ORDER[a.type] ?? 99) - (TYPE_ORDER[b.type] ?? 99));
    expect(sorted.map(o => o.type)).toEqual(["type", "table", "index", "view", "function", "procedure"]);
  });

  it("pushes an unrecognized object type to the end via the ?? 99 fallback instead of throwing", () => {
    const objects = [{ type: "mystery" }, { type: "type" }];
    const sorted = [...objects].sort((a, b) => (TYPE_ORDER[a.type] ?? 99) - (TYPE_ORDER[b.type] ?? 99));
    expect(sorted.map(o => o.type)).toEqual(["type", "mystery"]);
  });
});
