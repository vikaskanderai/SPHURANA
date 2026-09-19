import { Router } from "express";
import pkg from "pg";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { connectWithSslMode } from "../pgSsl.js";
import { tagInternal, SPHURANA_APPLICATION_NAME } from "../internalQueryTag.js";
import { quoteIdent, qualifiedName } from "../pgIdent.js";
import { assertValidConnectionParams, InvalidConnectionParamsError } from "../validateConnectionParams.js";
import { guardPoolErrors } from "../pgErrorGuard.js";

const { Pool } = pkg;
const execFileAsync = promisify(execFile);

export const diffRouter = Router();

function poolConfig(side) {
  const { host, port, database, user, password } = side || {};
  return {
    host,
    port: Number(port) || 5432,
    database,
    user,
    password,
    connectionTimeoutMillis: 5000,
    max: 3,
    application_name: SPHURANA_APPLICATION_NAME,
  };
}

// Opens and validates a pool for one side of the comparison, retrying
// without SSL if that side's mode is "prefer" and the server flatly
// doesn't support encrypted connections (see connectWithSslMode).
async function openValidatedPool(side, label) {
  try {
    return await connectWithSslMode(side?.ssl, async (ssl) => {
      const pool = guardPoolErrors(new Pool({ ...poolConfig(side), ssl }), `schemaDiff:${label}`);
      try {
        await pool.query(tagInternal("SELECT 1"));
        return pool;
      } catch (err) {
        await pool.end().catch(() => {});
        throw err;
      }
    });
  } catch (err) {
    throw new Error(`${label} connection failed: ${err.message}`);
  }
}

// Pulled straight from pg_catalog rather than information_schema so a single
// round trip per category gives everything needed to diff, with no N+1
// lookups for object definitions (pg_get_functiondef, pg_get_viewdef, etc.
// are all computed inline in the listing query itself).
async function fetchFullSchema(pool) {
  const [tableCols, constraintRows, viewRows, routineRows, typeRows, indexRows] = await Promise.all([
    pool.query(tagInternal(`
      SELECT n.nspname AS schema, c.relname AS table_name, a.attname AS column_name, a.attnum AS ordinal,
        format_type(a.atttypid, a.atttypmod) AS data_type,
        NOT a.attnotnull AS nullable,
        pg_get_expr(d.adbin, d.adrelid) AS column_default
      FROM pg_attribute a
      JOIN pg_class c ON c.oid = a.attrelid
      JOIN pg_namespace n ON n.oid = c.relnamespace
      LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
      WHERE c.relkind = 'r' AND a.attnum > 0 AND NOT a.attisdropped
        AND n.nspname NOT IN ('pg_catalog', 'information_schema')
      ORDER BY n.nspname, c.relname, a.attnum
    `)),
    // PRIMARY KEY / UNIQUE / FOREIGN KEY / CHECK constraints — columns alone
    // miss these entirely, so two tables with identical columns but a
    // different FK or CHECK looked completely identical to the old diff.
    pool.query(tagInternal(`
      SELECT n.nspname AS schema, c.relname AS table_name,
        con.conname AS name, pg_get_constraintdef(con.oid) AS definition
      FROM pg_constraint con
      JOIN pg_class c ON c.oid = con.conrelid
      JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE con.contype IN ('p', 'u', 'f', 'c')
        AND n.nspname NOT IN ('pg_catalog', 'information_schema')
      ORDER BY n.nspname, c.relname, con.conname
    `)),
    pool.query(tagInternal(`
      SELECT table_schema AS schema, table_name AS name,
        pg_get_viewdef(format('%I.%I', table_schema, table_name)::regclass, true) AS def
      FROM information_schema.views
      WHERE table_schema NOT IN ('pg_catalog', 'information_schema')
    `)),
    pool.query(tagInternal(`
      SELECT n.nspname AS schema, p.proname AS name, p.prokind,
        pg_get_functiondef(p.oid) AS def,
        format('%I.%I(%s)', n.nspname, p.proname, pg_get_function_identity_arguments(p.oid)) AS signature
      FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
      WHERE n.nspname NOT IN ('pg_catalog', 'information_schema') AND p.prokind IN ('f', 'p')
    `)),
    pool.query(tagInternal(`
      SELECT n.nspname AS schema, t.typname AS name,
        CASE t.typtype
          WHEN 'e' THEN (
            SELECT 'CREATE TYPE ' || format('%I.%I', n.nspname, t.typname) || ' AS ENUM (' ||
              string_agg(quote_literal(e.enumlabel), ', ' ORDER BY e.enumsortorder) || ');'
            FROM pg_enum e WHERE e.enumtypid = t.oid
          )
          WHEN 'd' THEN
            'CREATE DOMAIN ' || format('%I.%I', n.nspname, t.typname) || ' AS ' || format_type(t.typbasetype, t.typtypmod)
            || CASE WHEN t.typnotnull THEN ' NOT NULL' ELSE '' END
            || CASE WHEN t.typdefault IS NOT NULL THEN ' DEFAULT ' || t.typdefault ELSE '' END || ';'
          ELSE (
            SELECT 'CREATE TYPE ' || format('%I.%I', n.nspname, t.typname) || ' AS (' ||
              string_agg(format('%I %s', a.attname, format_type(a.atttypid, a.atttypmod)), ', ' ORDER BY a.attnum) || ');'
            FROM pg_attribute a WHERE a.attrelid = t.typrelid AND a.attnum > 0 AND NOT a.attisdropped
          )
        END AS ddl
      FROM pg_type t
      JOIN pg_namespace n ON n.oid = t.typnamespace
      LEFT JOIN pg_class c ON c.oid = t.typrelid
      WHERE n.nspname NOT IN ('pg_catalog', 'information_schema')
        AND (t.typtype IN ('e', 'd') OR (t.typtype = 'c' AND c.relkind = 'c'))
    `)),
    pool.query(tagInternal(`
      SELECT schemaname AS schema, indexname AS name, indexdef
      FROM pg_indexes
      WHERE schemaname NOT IN ('pg_catalog', 'information_schema')
    `)),
  ]);

  const tables = new Map();
  const ensureTable = (schema, name) => {
    const key = `${schema}.${name}`;
    if (!tables.has(key)) tables.set(key, { schema, name, columns: [], constraints: [] });
    return tables.get(key);
  };
  for (const row of tableCols.rows) {
    ensureTable(row.schema, row.table_name).columns.push({
      name: row.column_name, dataType: row.data_type,
      nullable: row.nullable, default: row.column_default,
    });
  }
  for (const row of constraintRows.rows) {
    ensureTable(row.schema, row.table_name).constraints.push({
      name: row.name, definition: row.definition,
    });
  }

  const views = new Map(viewRows.rows.map(r => [`${r.schema}.${r.name}`, r]));
  const functions = new Map(routineRows.rows.filter(r => r.prokind === "f").map(r => [`${r.schema}.${r.name}`, r]));
  const procedures = new Map(routineRows.rows.filter(r => r.prokind === "p").map(r => [`${r.schema}.${r.name}`, r]));
  const types = new Map(typeRows.rows.map(r => [`${r.schema}.${r.name}`, r]));
  const indexes = new Map(indexRows.rows.map(r => [`${r.schema}.${r.name}`, r]));

  return { tables, views, functions, procedures, types, indexes };
}

// Plain LCS line diff — fine for DDL-sized text (tens to low hundreds of
// lines). Falls back to a blunt "replace" for pathologically large objects
// so a huge system view can't blow up the O(n*m) DP table.
export function diffLines(oldText, newText) {
  const a = (oldText || "").split("\n");
  const b = (newText || "").split("\n");
  if (a.length * b.length > 400000) {
    return [...a.map(t => ({ m: "-", t })), ...b.map(t => ({ m: "+", t }))];
  }
  const n = a.length, m = b.length;
  const dp = Array.from({ length: n + 1 }, () => new Array(m + 1).fill(0));
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      dp[i][j] = a[i] === b[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
    }
  }
  const lines = [];
  let i = 0, j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) { lines.push({ m: " ", t: a[i] }); i++; j++; }
    else if (dp[i + 1][j] >= dp[i][j + 1]) { lines.push({ m: "-", t: a[i] }); i++; }
    else { lines.push({ m: "+", t: b[j] }); j++; }
  }
  while (i < n) { lines.push({ m: "-", t: a[i] }); i++; }
  while (j < m) { lines.push({ m: "+", t: b[j] }); j++; }
  return lines;
}

// Full pg_dump DDL for one table, for the side-by-side DISPLAY only — not
// used for the migration script itself (which uses the leaner DROP/ALTER
// statements below). Returns null on failure so a permissions issue on one
// table degrades to the column-only view instead of failing the whole
// compare.
async function dumpTableDDL(side, schema, name) {
  const { host, port, user, password } = poolConfig(side);
  try {
    const { stdout } = await execFileAsync("pg_dump", [
      "--schema-only", "--no-owner", "--no-privileges",
      "-h", host, "-p", String(port), "-U", user, "-d", side.database,
      "-t", qualifiedName(schema, name),
    ], { env: { ...process.env, PGPASSWORD: password }, maxBuffer: 10 * 1024 * 1024 });
    return stdout.split("\n")
      .filter(l => { const x = l.trim(); return x !== "" && !x.startsWith("--") && !x.startsWith("SET ") && !x.startsWith("SELECT pg_catalog.set_config") && !x.startsWith("\\restrict") && !x.startsWith("\\unrestrict"); })
      .join("\n").trim();
  } catch {
    return null;
  }
}

export function diffTableColumns(s, t) {
  const sCols = new Map(s.columns.map(c => [c.name, c]));
  const tCols = new Map(t.columns.map(c => [c.name, c]));
  const qname = qualifiedName(t.schema, t.name);
  const lines = [];
  for (const [name, tc] of tCols) {
    const sc = sCols.get(name);
    if (!sc) {
      let def = `ADD COLUMN ${quoteIdent(name)} ${tc.dataType}`;
      if (!tc.nullable) def += " NOT NULL";
      if (tc.default) def += ` DEFAULT ${tc.default}`;
      lines.push({ m: "+", t: `ALTER TABLE ${qname} ${def};` });
    }
  }
  for (const [name, sc] of sCols) {
    if (!tCols.has(name)) lines.push({ m: "-", t: `ALTER TABLE ${qname} DROP COLUMN ${quoteIdent(sc.name)};` });
  }
  for (const [name, tc] of tCols) {
    const sc = sCols.get(name);
    if (!sc) continue;
    if (sc.dataType !== tc.dataType) lines.push({ m: "+", t: `ALTER TABLE ${qname} ALTER COLUMN ${quoteIdent(name)} TYPE ${tc.dataType};` });
    if (sc.nullable !== tc.nullable) lines.push({ m: "+", t: `ALTER TABLE ${qname} ALTER COLUMN ${quoteIdent(name)} ${tc.nullable ? "DROP NOT NULL" : "SET NOT NULL"};` });
    if (sc.default !== tc.default) {
      lines.push({ m: "+", t: tc.default
        ? `ALTER TABLE ${qname} ALTER COLUMN ${quoteIdent(name)} SET DEFAULT ${tc.default};`
        : `ALTER TABLE ${qname} ALTER COLUMN ${quoteIdent(name)} DROP DEFAULT;` });
    }
  }
  if (lines.length === 0) return null;
  return { lines, sql: lines.map(l => l.t).join("\n") };
}

// PRIMARY KEY / UNIQUE / FOREIGN KEY / CHECK constraints. A constraint's
// definition can't be altered in place — a changed one has to be dropped and
// re-added, matching how Postgres itself requires you to do it.
export function diffTableConstraints(s, t) {
  const sCons = new Map((s.constraints || []).map(c => [c.name, c]));
  const tCons = new Map((t.constraints || []).map(c => [c.name, c]));
  const qname = qualifiedName(t.schema, t.name);
  // Kept apart rather than emitted as one list, because they belong at
  // opposite ends of the migration: drops have to happen before the column
  // changes and adds have to happen after them. See the caller for why.
  const drops = [];
  const adds = [];
  for (const [name, tc] of tCons) {
    const sc = sCons.get(name);
    if (!sc) {
      adds.push({ m: "+", t: `ALTER TABLE ${qname} ADD CONSTRAINT ${quoteIdent(name)} ${tc.definition};` });
    } else if (sc.definition !== tc.definition) {
      // A definition can't be altered in place — Postgres requires the
      // drop-and-re-add that this pair spells out.
      drops.push({ m: "-", t: `ALTER TABLE ${qname} DROP CONSTRAINT ${quoteIdent(name)};` });
      adds.push({ m: "+", t: `ALTER TABLE ${qname} ADD CONSTRAINT ${quoteIdent(name)} ${tc.definition};` });
    }
  }
  for (const [name, sc] of sCons) {
    if (!tCons.has(name)) drops.push({ m: "-", t: `ALTER TABLE ${qname} DROP CONSTRAINT ${quoteIdent(sc.name)};` });
  }
  if (drops.length === 0 && adds.length === 0) return null;
  const lines = [...drops, ...adds];
  return { drops, adds, lines, sql: lines.map(l => l.t).join("\n") };
}

const linesToSql = (lines) => (lines || []).map(l => l.t).join("\n");

export const REMOVE_TYPE_ORDER = { procedure: 0, function: 1, view: 2, index: 3, table: 4, type: 5 };
export const CREATE_TYPE_ORDER = { type: 0, table: 1, index: 2, view: 3, function: 4, procedure: 5 };
export const CHANGE_PHASE = { removed: 0, modified: 1, added: 2 };

diffRouter.post("/compare", async (req, res) => {
  const { source, target } = req.body || {};
  if (!source?.host || !source?.database || !target?.host || !target?.database) {
    return res.status(400).json({ error: "Both a source and a target connection are required." });
  }
  try {
    assertValidConnectionParams(source);
    assertValidConnectionParams(target);
  } catch (err) {
    if (err instanceof InvalidConnectionParamsError) return res.status(400).json({ error: err.message });
    throw err;
  }

  let sourcePool, targetPool;
  try {
    try {
      sourcePool = await openValidatedPool(source, "Source");
    } catch (err) {
      return res.status(400).json({ error: err.message });
    }
    try {
      targetPool = await openValidatedPool(target, "Target");
    } catch (err) {
      return res.status(400).json({ error: err.message });
    }

    const [src, tgt] = await Promise.all([fetchFullSchema(sourcePool), fetchFullSchema(targetPool)]);
    const results = [];

    // Tables: column-level diff drives the migration `sql` (lean ALTER
    // statements), but the `lines` shown in the side-by-side view come from
    // full pg_dump DDL on whichever side(s) the table exists on — full
    // context (including constraints/PK/FK the column scan doesn't cover),
    // not just the delta. Falls back to the column-only view if a dump fails.
    const tableKeys = new Set([...src.tables.keys(), ...tgt.tables.keys()]);
    for (const key of tableKeys) {
      const s = src.tables.get(key), t = tgt.tables.get(key);
      if (!s && t) {
        const ddl = await dumpTableDDL(target, t.schema, t.name);
        const text = ddl ?? `-- (full definition unavailable)`;
        results.push({ name: key, type: "table", change: "added", lines: text.split("\n").map(l => ({ m: "+", t: l })), sql: ddl ?? text });
      } else if (s && !t) {
        const sql = `DROP TABLE IF EXISTS ${qualifiedName(s.schema, s.name)};`;
        const ddl = await dumpTableDDL(source, s.schema, s.name);
        const text = ddl ?? sql;
        results.push({ name: key, type: "table", change: "removed", lines: text.split("\n").map(l => ({ m: "-", t: l })), sql });
      } else {
        // Either diff alone can be null (e.g. identical columns but a
        // changed FK) — a table only counts as unmodified when BOTH are.
        const colDiff = diffTableColumns(s, t);
        const conDiff = diffTableConstraints(s, t);
        if (colDiff || conDiff) {
          // Order matters, and getting it wrong breaks the generated script
          // on its own output. Dropping a column in Postgres silently
          // auto-drops any constraint that depends on it, so emitting column
          // drops first left the migration's own later "DROP CONSTRAINT" for
          // that same constraint failing with "constraint does not exist" —
          // halting the script partway through, after it had already applied
          // real changes. Constraint drops therefore come first, then the
          // column changes, then constraint adds last (a constraint can only
          // be added once the columns it covers exist).
          const sql = [
            linesToSql(conDiff?.drops),
            colDiff?.sql,
            linesToSql(conDiff?.adds),
          ].filter(Boolean).join("\n");
          const fallbackLines = [...(conDiff?.drops || []), ...(colDiff?.lines || []), ...(conDiff?.adds || [])];
          const [sDdl, tDdl] = await Promise.all([dumpTableDDL(source, s.schema, s.name), dumpTableDDL(target, t.schema, t.name)]);
          const lines = (sDdl && tDdl) ? diffLines(sDdl, tDdl) : fallbackLines;
          results.push({ name: key, type: "table", change: "modified", lines, sql });
        }
      }
    }

    // Views, functions, procedures, types, indexes: generic add/remove/modify
    // by comparing definition text, using the same drop-then-create
    // convention as the Script Generator for anything that changed.
    const kinds = [
      { key: "views", type: "view",
        buildCreate: r => `CREATE VIEW ${qualifiedName(r.schema, r.name)} AS\n${r.def};`,
        buildDrop: r => `DROP VIEW IF EXISTS ${qualifiedName(r.schema, r.name)};`,
        defText: r => r.def },
      { key: "functions", type: "function",
        buildCreate: r => `${r.def};`,
        buildDrop: r => `DROP ROUTINE IF EXISTS ${r.signature};`,
        defText: r => r.def },
      { key: "procedures", type: "procedure",
        buildCreate: r => `${r.def};`,
        buildDrop: r => `DROP ROUTINE IF EXISTS ${r.signature};`,
        defText: r => r.def },
      { key: "types", type: "type",
        buildCreate: r => r.ddl,
        buildDrop: r => `DROP TYPE IF EXISTS ${qualifiedName(r.schema, r.name)};`,
        defText: r => r.ddl },
      { key: "indexes", type: "index",
        buildCreate: r => `${r.indexdef.replace(/^(CREATE(?: UNIQUE)? INDEX) /, "$1 IF NOT EXISTS ")};`,
        buildDrop: r => `DROP INDEX IF EXISTS ${qualifiedName(r.schema, r.name)};`,
        defText: r => r.indexdef },
    ];

    for (const { key, type, buildCreate, buildDrop, defText } of kinds) {
      const sMap = src[key], tMap = tgt[key];
      const allKeys = new Set([...sMap.keys(), ...tMap.keys()]);
      for (const objKey of allKeys) {
        const s = sMap.get(objKey), t = tMap.get(objKey);
        if (!s && t) {
          const sql = buildCreate(t);
          results.push({ name: objKey, type, change: "added", lines: sql.split("\n").map(l => ({ m: "+", t: l })), sql });
        } else if (s && !t) {
          // Display the full original definition (not just the terse DROP
          // that's actually used for `sql`) so removed objects get the same
          // full-context side-by-side view as added ones.
          const sql = buildDrop(s);
          const displayText = buildCreate(s);
          results.push({ name: objKey, type, change: "removed", lines: displayText.split("\n").map(l => ({ m: "-", t: l })), sql });
        } else if (defText(s) !== defText(t)) {
          const lines = diffLines(defText(s), defText(t));
          const sql = `${buildDrop(s)}\n${buildCreate(t)}`;
          results.push({ name: objKey, type, change: "modified", lines, sql });
        }
      }
    }

    results.sort((a, b) => (CREATE_TYPE_ORDER[a.type] ?? 99) - (CREATE_TYPE_ORDER[b.type] ?? 99) || a.name.localeCompare(b.name));

    const migrationSql = [...results]
      .sort((a, b) => {
        const phaseDiff = CHANGE_PHASE[a.change] - CHANGE_PHASE[b.change];
        if (phaseDiff !== 0) return phaseDiff;
        const order = a.change === "removed" ? REMOVE_TYPE_ORDER : CREATE_TYPE_ORDER;
        return (order[a.type] ?? 99) - (order[b.type] ?? 99);
      })
      .map(r => `-- ${r.name} (${r.change})\n${r.sql}`)
      .join("\n\n");

    const summary = results.reduce((acc, r) => { acc[r.change] = (acc[r.change] || 0) + 1; return acc; }, {});
    res.json({ diffs: results, migrationSql, summary });
  } catch (err) {
    res.status(500).json({ error: err.message });
  } finally {
    await Promise.all([sourcePool?.end().catch(() => {}), targetPool?.end().catch(() => {})]);
  }
});
