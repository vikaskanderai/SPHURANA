import { describe, it, expect } from "vitest";
import {
  diffLines,
  diffTableColumns,
  diffTableConstraints,
  REMOVE_TYPE_ORDER,
  CREATE_TYPE_ORDER,
  CHANGE_PHASE,
} from "../server/routes/schemaDiff.js";

describe("diffLines (LCS line diff)", () => {
  it("returns all-unchanged (' ') lines for identical text", () => {
    const lines = diffLines("a\nb\nc", "a\nb\nc");
    expect(lines).toEqual([{ m: " ", t: "a" }, { m: " ", t: "b" }, { m: " ", t: "c" }]);
  });

  it("marks a single changed line as a remove+add pair around the unchanged context", () => {
    const lines = diffLines("a\nb\nc", "a\nX\nc");
    expect(lines).toEqual([
      { m: " ", t: "a" },
      { m: "-", t: "b" },
      { m: "+", t: "X" },
      { m: " ", t: "c" },
    ]);
  });

  it("marks every line as added when the old side is empty", () => {
    const lines = diffLines("", "a\nb");
    // "".split("\n") is [""], so the diff includes one leading unchanged/removed
    // empty-string line — documented actual behavior of the naive split.
    expect(lines).toEqual([{ m: "-", t: "" }, { m: "+", t: "a" }, { m: "+", t: "b" }]);
  });

  it("handles both sides empty", () => {
    expect(diffLines("", "")).toEqual([{ m: " ", t: "" }]);
  });

  it("treats null/undefined input as an empty string rather than throwing", () => {
    expect(() => diffLines(null, undefined)).not.toThrow();
    expect(diffLines(null, undefined)).toEqual([{ m: " ", t: "" }]);
  });

  it("falls back to a blunt full replace when a*b exceeds 400000 (guards the O(n*m) DP table)", () => {
    const a = Array.from({ length: 700 }, (_, i) => `line${i}`).join("\n"); // 700 lines
    const b = Array.from({ length: 700 }, (_, i) => `other${i}`).join("\n"); // 700*700 = 490000 > 400000
    const lines = diffLines(a, b);
    expect(lines.filter(l => l.m === "-")).toHaveLength(700);
    expect(lines.filter(l => l.m === "+")).toHaveLength(700);
    // Blunt fallback: all removals listed before all additions, no interleaving/LCS alignment.
    expect(lines[0]).toEqual({ m: "-", t: "line0" });
    expect(lines.at(-1)).toEqual({ m: "+", t: "other699" });
  });
});

function col(name, dataType, nullable, def = null) {
  return { name, dataType, nullable, default: def };
}
function con(name, definition) {
  return { name, definition };
}
function table(schema, name, columns, constraints = []) {
  return { schema, name, columns, constraints };
}

describe("diffTableColumns", () => {
  it("returns null when both sides have identical columns (no diff to show)", () => {
    const s = table("public", "accounts", [col("id", "bigint", false)]);
    const t = table("public", "accounts", [col("id", "bigint", false)]);
    expect(diffTableColumns(s, t)).toBeNull();
  });

  it("emits ADD COLUMN for a column only present in the target", () => {
    const s = table("public", "accounts", [col("id", "bigint", false)]);
    const t = table("public", "accounts", [col("id", "bigint", false), col("email", "text", true)]);
    const diff = diffTableColumns(s, t);
    expect(diff.sql).toBe('ALTER TABLE "public"."accounts" ADD COLUMN "email" text;');
  });

  it("includes NOT NULL and DEFAULT in the generated ADD COLUMN when applicable", () => {
    const s = table("public", "accounts", []);
    const t = table("public", "accounts", [col("status", "text", false, "'active'")]);
    const diff = diffTableColumns(s, t);
    expect(diff.sql).toBe("ALTER TABLE \"public\".\"accounts\" ADD COLUMN \"status\" text NOT NULL DEFAULT 'active';");
  });

  it("emits DROP COLUMN for a column only present in the source", () => {
    const s = table("public", "accounts", [col("id", "bigint", false), col("legacy_flag", "boolean", true)]);
    const t = table("public", "accounts", [col("id", "bigint", false)]);
    const diff = diffTableColumns(s, t);
    expect(diff.sql).toBe('ALTER TABLE "public"."accounts" DROP COLUMN "legacy_flag";');
  });

  it("emits ALTER COLUMN TYPE when the data type changed", () => {
    const s = table("public", "accounts", [col("id", "integer", false)]);
    const t = table("public", "accounts", [col("id", "bigint", false)]);
    const diff = diffTableColumns(s, t);
    expect(diff.sql).toBe('ALTER TABLE "public"."accounts" ALTER COLUMN "id" TYPE bigint;');
  });

  it("emits SET NOT NULL / DROP NOT NULL correctly for a nullability change in either direction", () => {
    const becameNotNull = diffTableColumns(
      table("public", "t", [col("x", "int", true)]),
      table("public", "t", [col("x", "int", false)])
    );
    expect(becameNotNull.sql).toBe('ALTER TABLE "public"."t" ALTER COLUMN "x" SET NOT NULL;');

    const becameNullable = diffTableColumns(
      table("public", "t", [col("x", "int", false)]),
      table("public", "t", [col("x", "int", true)])
    );
    expect(becameNullable.sql).toBe('ALTER TABLE "public"."t" ALTER COLUMN "x" DROP NOT NULL;');
  });

  it("emits SET DEFAULT / DROP DEFAULT correctly, including the real-bug scenario of a dropped nextval() sequence default", () => {
    const droppedDefault = diffTableColumns(
      table("public", "accounts", [col("id", "bigint", false, "nextval('accounts_id_seq'::regclass)")]),
      table("public", "accounts", [col("id", "bigint", false, null)])
    );
    expect(droppedDefault.sql).toBe('ALTER TABLE "public"."accounts" ALTER COLUMN "id" DROP DEFAULT;');

    const addedDefault = diffTableColumns(
      table("public", "accounts", [col("id", "bigint", false, null)]),
      table("public", "accounts", [col("id", "bigint", false, "nextval('accounts_id_seq'::regclass)")])
    );
    expect(addedDefault.sql).toBe('ALTER TABLE "public"."accounts" ALTER COLUMN "id" SET DEFAULT nextval(\'accounts_id_seq\'::regclass);');
  });

  it("combines an added column, a relaxed NOT NULL, and a dropped default in one diff (mirrors the documented real regression test)", () => {
    const s = table("public", "accounts", [
      col("id", "bigint", false, "nextval('accounts_id_seq'::regclass)"),
      col("name", "text", false),
    ]);
    const t = table("public", "accounts", [
      col("id", "bigint", false, null),
      col("name", "text", true),
      col("email", "text", true),
    ]);
    const diff = diffTableColumns(s, t);
    expect(diff.sql.split("\n").sort()).toEqual([
      'ALTER TABLE "public"."accounts" ADD COLUMN "email" text;',
      'ALTER TABLE "public"."accounts" ALTER COLUMN "id" DROP DEFAULT;',
      'ALTER TABLE "public"."accounts" ALTER COLUMN "name" DROP NOT NULL;',
    ].sort());
  });

  it("only emits ALTER COLUMN for columns that actually differ, not the whole table", () => {
    const s = table("public", "t", [col("a", "int", false), col("b", "text", true), col("c", "boolean", false)]);
    const t = table("public", "t", [col("a", "int", false), col("b", "text", true), col("c", "boolean", true)]);
    const diff = diffTableColumns(s, t);
    expect(diff.lines).toHaveLength(1);
    expect(diff.sql).toBe('ALTER TABLE "public"."t" ALTER COLUMN "c" DROP NOT NULL;');
  });

  it("quotes an identifier containing a double quote correctly (Postgres allows this in a quoted identifier)", () => {
    const s = table("public", 'weird"table', [col("id", "int", false)]);
    const t = table("public", 'weird"table', [col("id", "int", false), col('od"d name', "text", true)]);
    const diff = diffTableColumns(s, t);
    // Postgres's own escaping rule: a literal " inside a quoted identifier is doubled.
    expect(diff.sql).toBe('ALTER TABLE "public"."weird""table" ADD COLUMN "od""d name" text;');
  });
});

// Regression coverage for a real bug: fetchFullSchema() used to only ever
// query column metadata, so two tables with identical columns but a
// different UNIQUE/CHECK/FOREIGN KEY constraint weren't just missing from
// the migration script — diffTableColumns alone returned null for them, so
// the route never even flagged the table as "modified" in the first place.
describe("diffTableConstraints", () => {
  it("returns null when both sides have identical constraints", () => {
    const s = table("public", "accounts", [], [con("accounts_pkey", "PRIMARY KEY (id)")]);
    const t = table("public", "accounts", [], [con("accounts_pkey", "PRIMARY KEY (id)")]);
    expect(diffTableConstraints(s, t)).toBeNull();
  });

  it("emits ADD CONSTRAINT for a constraint only present in the target", () => {
    const s = table("public", "accounts", []);
    const t = table("public", "accounts", [], [con("accounts_email_key", "UNIQUE (email)")]);
    const diff = diffTableConstraints(s, t);
    expect(diff.sql).toBe('ALTER TABLE "public"."accounts" ADD CONSTRAINT "accounts_email_key" UNIQUE (email);');
  });

  it("emits DROP CONSTRAINT for a constraint only present in the source", () => {
    const s = table("public", "accounts", [], [con("accounts_email_key", "UNIQUE (email)")]);
    const t = table("public", "accounts", []);
    const diff = diffTableConstraints(s, t);
    expect(diff.sql).toBe('ALTER TABLE "public"."accounts" DROP CONSTRAINT "accounts_email_key";');
  });

  // Regression coverage for a real, reproduced failure: the generated
  // migration broke on its own output. Dropping a column in Postgres silently
  // auto-drops any constraint depending on it, so a script that dropped the
  // column first then issued its own explicit DROP CONSTRAINT halted with
  // 'constraint "orders_discount_check" of relation "orders" does not exist'
  // — partway through, after real changes had already been applied. Verified
  // against a real server in both orders. Drops and adds are kept separate so
  // the caller can put drops before the column changes and adds after them.
  describe("separates drops from adds so the caller can order the migration correctly", () => {
    it("reports a removed constraint as a drop, with no adds", () => {
      const s = table("public", "orders", [], [con("orders_discount_check", "CHECK ((discount >= 0))")]);
      const t = table("public", "orders", [], []);
      const diff = diffTableConstraints(s, t);
      expect(diff.drops.map(l => l.t)).toEqual(['ALTER TABLE "public"."orders" DROP CONSTRAINT "orders_discount_check";']);
      expect(diff.adds).toEqual([]);
    });

    it("reports a new constraint as an add, with no drops", () => {
      const s = table("public", "orders", [], []);
      const t = table("public", "orders", [], [con("orders_pkey", "PRIMARY KEY (id)")]);
      const diff = diffTableConstraints(s, t);
      expect(diff.drops).toEqual([]);
      expect(diff.adds.map(l => l.t)).toEqual(['ALTER TABLE "public"."orders" ADD CONSTRAINT "orders_pkey" PRIMARY KEY (id);']);
    });

    it("splits a changed constraint across both groups — dropped early, re-added late", () => {
      const s = table("public", "invoices", [], [con("fk", "FOREIGN KEY (a) REFERENCES b(id)")]);
      const t = table("public", "invoices", [], [con("fk", "FOREIGN KEY (a) REFERENCES b(id) ON DELETE CASCADE")]);
      const diff = diffTableConstraints(s, t);
      expect(diff.drops).toHaveLength(1);
      expect(diff.adds).toHaveLength(1);
      expect(diff.drops[0].t).toMatch(/DROP CONSTRAINT "fk"/);
      expect(diff.adds[0].t).toMatch(/ADD CONSTRAINT "fk"/);
    });

    it("keeps `lines` ordered drops-before-adds for display", () => {
      const s = table("public", "t", [], [con("gone", "CHECK ((x > 0))")]);
      const t = table("public", "t", [], [con("added", "CHECK ((y > 0))")]);
      const { lines } = diffTableConstraints(s, t);
      expect(lines.map(l => l.m)).toEqual(["-", "+"]);
    });
  });

  it("emits DROP + ADD for a constraint whose name matches but definition changed (Postgres has no ALTER CONSTRAINT-in-place)", () => {
    const s = table("public", "invoices", [], [con("invoices_account_id_fkey", "FOREIGN KEY (account_id) REFERENCES accounts(id)")]);
    const t = table("public", "invoices", [], [con("invoices_account_id_fkey", "FOREIGN KEY (account_id) REFERENCES accounts(id) ON DELETE CASCADE")]);
    const diff = diffTableConstraints(s, t);
    expect(diff.lines).toEqual([
      { m: "-", t: 'ALTER TABLE "public"."invoices" DROP CONSTRAINT "invoices_account_id_fkey";' },
      { m: "+", t: 'ALTER TABLE "public"."invoices" ADD CONSTRAINT "invoices_account_id_fkey" FOREIGN KEY (account_id) REFERENCES accounts(id) ON DELETE CASCADE;' },
    ]);
  });

  it("the core bug fix: identical columns but a different constraint must NOT be null — this is what the route checks to decide 'modified'", () => {
    const s = table("public", "accounts", [col("id", "bigint", false)], [con("accounts_pkey", "PRIMARY KEY (id)")]);
    const t = table("public", "accounts", [col("id", "bigint", false)], [con("accounts_pkey", "PRIMARY KEY (id)"), con("accounts_id_check", "CHECK (id > 0)")]);
    // Columns are identical — the old code path would have stopped here.
    expect(diffTableColumns(s, t)).toBeNull();
    // But the constraint sets differ, so this must be non-null.
    const conDiff = diffTableConstraints(s, t);
    expect(conDiff).not.toBeNull();
    expect(conDiff.sql).toBe('ALTER TABLE "public"."accounts" ADD CONSTRAINT "accounts_id_check" CHECK (id > 0);');
  });

  it("treats a table with no constraints array the same as an empty one, rather than throwing", () => {
    const s = { schema: "public", name: "t", columns: [] }; // no `constraints` key at all
    const t = table("public", "t", [], [con("t_pkey", "PRIMARY KEY (id)")]);
    expect(() => diffTableConstraints(s, t)).not.toThrow();
    expect(diffTableConstraints(s, t).sql).toBe('ALTER TABLE "public"."t" ADD CONSTRAINT "t_pkey" PRIMARY KEY (id);');
  });
});

describe("migration ordering maps", () => {
  it("REMOVE_TYPE_ORDER drops in reverse-dependency order: procedure, function, view, index, table, type", () => {
    expect(REMOVE_TYPE_ORDER).toEqual({ procedure: 0, function: 1, view: 2, index: 3, table: 4, type: 5 });
  });

  it("CREATE_TYPE_ORDER creates in forward-dependency order: type, table, index, view, function, procedure", () => {
    expect(CREATE_TYPE_ORDER).toEqual({ type: 0, table: 1, index: 2, view: 3, function: 4, procedure: 5 });
  });

  it("CHANGE_PHASE orders removed before modified before added", () => {
    expect(CHANGE_PHASE).toEqual({ removed: 0, modified: 1, added: 2 });
  });

  it("a mixed changeset sorts into removed(reverse-dep) -> modified -> added(forward-dep)", () => {
    const results = [
      { name: "new_view", type: "view", change: "added" },
      { name: "old_proc", type: "procedure", change: "removed" },
      { name: "changed_table", type: "table", change: "modified" },
      { name: "new_table", type: "table", change: "added" },
      { name: "old_table", type: "table", change: "removed" },
      { name: "old_type", type: "type", change: "removed" },
    ];
    const sorted = [...results].sort((a, b) => {
      const phaseDiff = CHANGE_PHASE[a.change] - CHANGE_PHASE[b.change];
      if (phaseDiff !== 0) return phaseDiff;
      const order = a.change === "removed" ? REMOVE_TYPE_ORDER : CREATE_TYPE_ORDER;
      return (order[a.type] ?? 99) - (order[b.type] ?? 99);
    });
    // removed phase: procedure(0) before table(4) before type(5)
    // then modified phase: changed_table
    // then added phase (forward order): table before view
    expect(sorted.map(r => r.name)).toEqual([
      "old_proc", "old_table", "old_type",
      "changed_table",
      "new_table", "new_view",
    ]);
  });
});
