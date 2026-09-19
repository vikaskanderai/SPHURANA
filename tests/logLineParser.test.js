import { describe, it, expect } from "vitest";
import { parseLogChunk } from "../server/logLineParser.js";

const PREFIX = (pid, user = "postgres", db = "sphurana_test") =>
  `2024-01-01 10:00:00.100 UTC [${pid}] ${user}@${db}`;

describe("parseLogChunk", () => {
  it("parses a single duration+statement LOG line into one entry", () => {
    const text = `${PREFIX(100)} LOG:  duration: 12.345 ms  statement: SELECT 1\n`;
    const { entries, leftover } = parseLogChunk(text, "");
    expect(leftover).toBe("");
    expect(entries).toEqual([
      { timestamp: "2024-01-01 10:00:00.100 UTC", pid: 100, user: "postgres", db: "sphurana_test", durationMs: 12.345, sql: "SELECT 1" },
    ]);
  });

  it("parses a plain 'statement:' LOG line (no duration) with durationMs: null", () => {
    const text = `${PREFIX(101)} LOG:  statement: SELECT now()\n`;
    const { entries } = parseLogChunk(text, "");
    expect(entries).toEqual([
      { timestamp: "2024-01-01 10:00:00.100 UTC", pid: 101, user: "postgres", db: "sphurana_test", durationMs: null, sql: "SELECT now()" },
    ]);
  });

  it("reconstructs a multi-line SQL statement from continuation lines", () => {
    const text =
      `${PREFIX(102)} LOG:  duration: 1.000 ms  statement: SELECT *\n` +
      `FROM accounts\n` +
      `WHERE id = 1\n`;
    const { entries } = parseLogChunk(text, "");
    expect(entries).toHaveLength(1);
    expect(entries[0].sql).toBe("SELECT *\nFROM accounts\nWHERE id = 1");
  });

  it("recognizes the extended-protocol 'execute' form and folds in a DETAIL parameters line", () => {
    const text =
      `${PREFIX(103)} LOG:  duration: 3.500 ms  execute <unnamed>: SELECT * FROM t WHERE id = $1\n` +
      `${PREFIX(103)} DETAIL:  parameters: $1 = '42'\n`;
    const { entries } = parseLogChunk(text, "");
    expect(entries).toHaveLength(1);
    expect(entries[0].durationMs).toBe(3.5);
    expect(entries[0].sql).toBe("SELECT * FROM t WHERE id = $1\nparameters: $1 = '42'");
  });

  it("ignores 'parse'/'bind' duration lines (no matching regex) so only 'execute' produces an entry", () => {
    const text =
      `${PREFIX(104)} LOG:  duration: 0.100 ms  parse <unnamed>: SELECT * FROM t WHERE id = $1\n` +
      `${PREFIX(104)} LOG:  duration: 0.050 ms  bind <unnamed>: SELECT * FROM t WHERE id = $1\n` +
      `${PREFIX(104)} LOG:  duration: 2.000 ms  execute <unnamed>: SELECT * FROM t WHERE id = $1\n`;
    const { entries } = parseLogChunk(text, "");
    expect(entries).toHaveLength(1);
    expect(entries[0].durationMs).toBe(2);
  });

  it("drops standalone non-LOG records (WARNING, FATAL) that have no paired STATEMENT", () => {
    const text =
      `${PREFIX(106)} WARNING:  some warning\n` +
      `${PREFIX(107)} FATAL:  connection terminated\n`;
    const { entries } = parseLogChunk(text, "");
    expect(entries).toEqual([]);
  });

  // A failing query never gets the normal "LOG: duration: ... statement:
  // ..." line at all — Postgres logs a separate ERROR record then a
  // STATEMENT record with the actual failing SQL. Before this fix, finalize()
  // only accepted LOG-level records, so both were silently dropped — the
  // query a DBA most wants to see (the one that failed) never appeared.
  describe("failed statements (ERROR + STATEMENT pairing)", () => {
    it("pairs an ERROR record with its immediately-following same-pid STATEMENT into one entry", () => {
      const text =
        `${PREFIX(105)} ERROR:  syntax error at or near "SELET"\n` +
        `${PREFIX(105)} STATEMENT:  SELET 1\n`;
      const { entries } = parseLogChunk(text, "");
      expect(entries).toEqual([
        { timestamp: "2024-01-01 10:00:00.100 UTC", pid: 105, user: "postgres", db: "sphurana_test", durationMs: null, sql: "SELET 1", error: 'syntax error at or near "SELET"' },
      ]);
    });

    it("folds a DETAIL line (e.g. a constraint violation's key detail) between ERROR and STATEMENT into the error text", () => {
      const text =
        `${PREFIX(110)} ERROR:  duplicate key value violates unique constraint "accounts_pkey"\n` +
        `${PREFIX(110)} DETAIL:  Key (id)=(5) already exists.\n` +
        `${PREFIX(110)} STATEMENT:  INSERT INTO accounts (id) VALUES (5)\n`;
      const { entries } = parseLogChunk(text, "");
      expect(entries).toHaveLength(1);
      expect(entries[0].sql).toBe("INSERT INTO accounts (id) VALUES (5)");
      expect(entries[0].error).toBe('duplicate key value violates unique constraint "accounts_pkey"\nKey (id)=(5) already exists.');
    });

    it("reconstructs a multi-line failing statement from continuation lines", () => {
      const text =
        `${PREFIX(111)} ERROR:  column "bogus" does not exist\n` +
        `${PREFIX(111)} STATEMENT:  SELECT bogus\n` +
        `FROM accounts\n`;
      const { entries } = parseLogChunk(text, "");
      expect(entries).toHaveLength(1);
      expect(entries[0].sql).toBe("SELECT bogus\nFROM accounts");
    });

    it("does NOT pair a STATEMENT with an ERROR from a different pid", () => {
      const text =
        `${PREFIX(112)} ERROR:  some error\n` +
        `${PREFIX(999)} STATEMENT:  SELECT 1\n`;
      const { entries } = parseLogChunk(text, "");
      // The pid-112 ERROR has no STATEMENT of its own -> dropped.
      // The pid-999 STATEMENT has no preceding same-pid ERROR -> also dropped
      // (an orphaned STATEMENT with unknown cause isn't shown).
      expect(entries).toEqual([]);
    });

    it("a normal successful query right after a failed one is still parsed correctly (current record properly reset)", () => {
      const text =
        `${PREFIX(113)} ERROR:  syntax error\n` +
        `${PREFIX(113)} STATEMENT:  SELCT 1\n` +
        `${PREFIX(113)} LOG:  duration: 5.000 ms  statement: SELECT 2\n`;
      const { entries } = parseLogChunk(text, "");
      expect(entries).toHaveLength(2);
      expect(entries[0]).toMatchObject({ sql: "SELCT 1", error: "syntax error" });
      expect(entries[1]).toMatchObject({ sql: "SELECT 2", durationMs: 5 });
      expect(entries[1].error).toBeUndefined();
    });
  });

  it("does not fold a DETAIL line into 'current' when the pid differs", () => {
    const text =
      `${PREFIX(200)} LOG:  duration: 1.000 ms  statement: SELECT 1\n` +
      `${PREFIX(999)} DETAIL:  parameters: $1 = 'x'\n`;
    const { entries } = parseLogChunk(text, "");
    // The first record finalizes as a normal entry; the DETAIL line (different
    // pid) starts its own record with level "DETAIL", which finalize() drops.
    expect(entries).toHaveLength(1);
    expect(entries[0].pid).toBe(200);
    expect(entries[0].sql).toBe("SELECT 1");
  });

  it("drops noise lines that appear before any record has started", () => {
    const text =
      `some stray boot-time log line with no prefix\n` +
      `${PREFIX(108)} LOG:  duration: 1.000 ms  statement: SELECT 2\n`;
    const { entries } = parseLogChunk(text, "");
    expect(entries).toHaveLength(1);
    expect(entries[0].sql).toBe("SELECT 2");
  });

  it("holds back a partial trailing line as leftover, and stitches it with the next chunk", () => {
    const chunk1 = `${PREFIX(109)} LOG:  duration: 1.000 ms  statement: SELECT 'part`;
    const { entries: e1, leftover } = parseLogChunk(chunk1, "");
    expect(e1).toEqual([]);
    expect(leftover).toBe(chunk1);

    const chunk2 = `ial value'\n`;
    const { entries: e2, leftover: leftover2 } = parseLogChunk(chunk2, leftover);
    expect(leftover2).toBe("");
    expect(e2).toHaveLength(1);
    expect(e2[0].sql).toBe("SELECT 'partial value'");
  });

  it("returns no entries and empty leftover for empty input", () => {
    const { entries, leftover } = parseLogChunk("", "");
    expect(entries).toEqual([]);
    expect(leftover).toBe("");
  });
});
