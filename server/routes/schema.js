import { Router } from "express";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { getConnection } from "../connectionStore.js";
import { getPoolForDatabase } from "../schemaConnections.js";
import { tagInternal } from "../internalQueryTag.js";
import { quoteIdent, qualifiedName } from "../pgIdent.js";
import { InvalidConnectionParamsError } from "../validateConnectionParams.js";

const execFileAsync = promisify(execFile);

export const schemaRouter = Router();

// A malformed `db` is the caller's mistake, not a server fault — report it as
// one. getPoolForDatabase() rejects it before it can reach pg (where it would
// crash the process rather than fail the request).
function statusForError(err) {
  return err instanceof InvalidConnectionParamsError ? 400 : 500;
}

function requireConnection(req, res, next) {
  const conn = getConnection(req.sessionID, "primary");
  if (!conn) return res.status(409).json({ error: "No active database connection." });
  req.dbConn = conn;
  next();
}

schemaRouter.get("/tree", requireConnection, async (req, res) => {
  const dbName = req.query.db || req.dbConn.meta.database;
  try {
    const pool = await getPoolForDatabase(req.sessionID, dbName);
    const [{ rows: tables }, { rows: views }, { rows: functions }, { rows: procedures }, { rows: types }, { rows: indexes }] = await Promise.all([
      pool.query(tagInternal(`
        SELECT table_schema AS schema, table_name AS name
        FROM information_schema.tables
        WHERE table_type = 'BASE TABLE' AND table_schema NOT IN ('pg_catalog', 'information_schema')
        ORDER BY table_schema, table_name
      `)),
      pool.query(tagInternal(`
        SELECT table_schema AS schema, table_name AS name
        FROM information_schema.views
        WHERE table_schema NOT IN ('pg_catalog', 'information_schema')
        ORDER BY table_schema, table_name
      `)),
      pool.query(tagInternal(`
        SELECT n.nspname AS schema, p.proname AS name
        FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
        WHERE n.nspname NOT IN ('pg_catalog', 'information_schema') AND p.prokind = 'f'
        ORDER BY 1, 2
      `)),
      pool.query(tagInternal(`
        SELECT n.nspname AS schema, p.proname AS name
        FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
        WHERE n.nspname NOT IN ('pg_catalog', 'information_schema') AND p.prokind = 'p'
        ORDER BY 1, 2
      `)),
      // typtype 'e'/'d' are enums/domains; typtype 'c' also covers the implicit
      // row type Postgres creates for every table/view, so that case only
      // counts when the backing relation is itself a standalone composite type.
      pool.query(tagInternal(`
        SELECT n.nspname AS schema, t.typname AS name
        FROM pg_type t
        JOIN pg_namespace n ON n.oid = t.typnamespace
        LEFT JOIN pg_class c ON c.oid = t.typrelid
        WHERE n.nspname NOT IN ('pg_catalog', 'information_schema')
          AND (t.typtype IN ('e', 'd') OR (t.typtype = 'c' AND c.relkind = 'c'))
        ORDER BY 1, 2
      `)),
      pool.query(tagInternal(`
        SELECT schemaname AS schema, indexname AS name
        FROM pg_indexes
        WHERE schemaname NOT IN ('pg_catalog', 'information_schema')
        ORDER BY 1, 2
      `)),
    ]);

    const tree = {};
    const ensure = (schema) => (tree[schema] ??= { tables: [], views: [], functions: [], procedures: [], types: [], indexes: [] });
    for (const t of tables) ensure(t.schema).tables.push(t.name);
    for (const v of views) ensure(v.schema).views.push(v.name);
    for (const f of functions) ensure(f.schema).functions.push(f.name);
    for (const p of procedures) ensure(p.schema).procedures.push(p.name);
    for (const ty of types) ensure(ty.schema).types.push(ty.name);
    for (const i of indexes) ensure(i.schema).indexes.push(i.name);

    res.json({ schema: tree });
  } catch (err) {
    res.status(statusForError(err)).json({ error: err.message });
  }
});

// pg_dump's schema-only output includes header comments, SET statements,
// search_path setup, and (on newer pg_dump versions) \restrict/\unrestrict
// psql meta-commands wrapping the dump — all noise for a "generate a script
// for this object" feature. Keep only the actual DDL.
//
// Matched case-insensitively: pg_dump has always emitted "SET " in
// uppercase, but relying on that exact casing forever is exactly the kind of
// assumption that breaks silently the moment it stops holding (a future pg
// version, a wrapper tool, a locale quirk) — a stray "SET ..." line
// surviving here shows up as a visible, confusing line in the generated
// script rather than a hard failure, so there's no cost to matching it more
// permissively.
const SET_STATEMENT_RE = /^SET\s/i;

export function stripPgDumpNoise(text) {
  return text
    .split("\n")
    .filter(line => {
      const t = line.trim();
      return t !== "" && !t.startsWith("--") && !SET_STATEMENT_RE.test(t) && !/^SELECT\s+pg_catalog\.set_config/i.test(t)
        && !t.startsWith("\\restrict") && !t.startsWith("\\unrestrict");
    })
    .join("\n")
    .trim();
}

// Generation order: data types first (tables/views may depend on them),
// then tables, then indexes (which depend on their table existing), then
// views/functions/procedures (which may depend on any of the above).
// Index wasn't called out explicitly in the requested ordering — it's placed
// right after Table since an index can't be created before its table exists.
export const TYPE_ORDER = { type: 0, table: 1, index: 2, view: 3, function: 4, procedure: 5 };

// Tables and indexes generate as CREATE ... IF NOT EXISTS, so re-running the
// script is a no-op if the object already exists. Views, functions,
// procedures, and types have no such safe form in Postgres DDL — they
// generate as DROP IF EXISTS + CREATE, so re-running the script drops and
// recreates them (losing any GRANTs) even when nothing changed.
const destructiveWarning = (type) =>
  `-- ⚠ DESTRUCTIVE: re-running this DROPs the existing ${type} (losing any GRANTs on it) before recreating it — unlike tables/indexes, ${type}s have no "IF NOT EXISTS" form in Postgres.`;

schemaRouter.post("/ddl", requireConnection, async (req, res) => {
  const { db, objects } = req.body || {};
  const dbName = db || req.dbConn.meta.database;
  if (!Array.isArray(objects) || objects.length === 0) {
    return res.status(400).json({ error: "No objects selected." });
  }
  try {
    const pool = await getPoolForDatabase(req.sessionID, dbName);
    const { host, port, user, password } = pool.options;
    const parts = [];
    const destructive = [];
    const orderedObjects = [...objects].sort((a, b) => (TYPE_ORDER[a.type] ?? 99) - (TYPE_ORDER[b.type] ?? 99));

    for (const obj of orderedObjects) {
      if (obj.type === "function" || obj.type === "procedure") {
        // pg_get_functiondef handles both functions and procedures (PG11+) —
        // the lookup doesn't need to care which prokind it actually is.
        // pg_get_function_identity_arguments gives the exact argument-type
        // list DROP needs to pick the right overload, without depending on
        // the session's search_path the way an oid::regprocedure cast would.
        const { rows } = await pool.query(
          tagInternal(`
            SELECT
              pg_get_functiondef(p.oid) AS def,
              format('%I.%I(%s)', n.nspname, p.proname, pg_get_function_identity_arguments(p.oid)) AS signature
            FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
            WHERE n.nspname = $1 AND p.proname = $2
            LIMIT 1
          `),
          [obj.schema, obj.name]
        );
        // DROP ROUTINE (PG11+) covers both functions and procedures, so this
        // doesn't need to branch on which one it actually is.
        if (rows[0]) {
          destructive.push({ schema: obj.schema, name: obj.name, type: obj.type });
          parts.push(`-- ${obj.schema}.${obj.name}\n${destructiveWarning(obj.type)}\nDROP ROUTINE IF EXISTS ${rows[0].signature};\n${rows[0].def};`);
        }
      } else if (obj.type === "index") {
        const { rows } = await pool.query(
          tagInternal(`SELECT indexdef FROM pg_indexes WHERE schemaname = $1 AND indexname = $2`),
          [obj.schema, obj.name]
        );
        if (rows[0]) {
          const ddl = rows[0].indexdef.replace(/^(CREATE(?: UNIQUE)? INDEX) /, "$1 IF NOT EXISTS ");
          parts.push(`-- ${obj.schema}.${obj.name}\n${ddl};`);
        }
      } else if (obj.type === "type") {
        // One query, branching on typtype, covers all three kinds of
        // user-defined type — enum, domain, and standalone composite.
        const { rows } = await pool.query(
          tagInternal(`
            WITH target AS (
              SELECT t.oid, t.typtype, t.typbasetype, t.typtypmod, t.typnotnull, t.typdefault, t.typrelid, n.nspname, t.typname
              FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace
              WHERE n.nspname = $1 AND t.typname = $2
            )
            SELECT CASE target.typtype
              WHEN 'e' THEN (
                SELECT 'CREATE TYPE ' || format('%I.%I', target.nspname, target.typname) || ' AS ENUM (' ||
                  string_agg(quote_literal(e.enumlabel), ', ' ORDER BY e.enumsortorder) || ');'
                FROM pg_enum e WHERE e.enumtypid = target.oid
              )
              WHEN 'd' THEN
                'CREATE DOMAIN ' || format('%I.%I', target.nspname, target.typname) || ' AS ' || format_type(target.typbasetype, target.typtypmod)
                || CASE WHEN target.typnotnull THEN ' NOT NULL' ELSE '' END
                || CASE WHEN target.typdefault IS NOT NULL THEN ' DEFAULT ' || target.typdefault ELSE '' END || ';'
              ELSE (
                SELECT 'CREATE TYPE ' || format('%I.%I', target.nspname, target.typname) || ' AS (' ||
                  string_agg(format('%I %s', a.attname, format_type(a.atttypid, a.atttypmod)), ', ' ORDER BY a.attnum) || ');'
                FROM pg_attribute a WHERE a.attrelid = target.typrelid AND a.attnum > 0 AND NOT a.attisdropped
              )
            END AS ddl
            FROM target
          `),
          [obj.schema, obj.name]
        );
        if (rows[0]?.ddl) {
          destructive.push({ schema: obj.schema, name: obj.name, type: obj.type });
          const dropStmt = `DROP TYPE IF EXISTS ${qualifiedName(obj.schema, obj.name)};`;
          parts.push(`-- ${obj.schema}.${obj.name}\n${destructiveWarning(obj.type)}\n${dropStmt}\n${rows[0].ddl}`);
        }
      } else if (obj.type === "view") {
        // pg_dump reconstructs the full CREATE VIEW accurately — reuse it
        // rather than hand-rolling from catalogs, just prefix a DROP.
        const { stdout } = await execFileAsync("pg_dump", [
          "--schema-only", "--no-owner", "--no-privileges",
          "-h", host, "-p", String(port), "-U", user, "-d", dbName,
          "-t", qualifiedName(obj.schema, obj.name),
        ], { env: { ...process.env, PGPASSWORD: password }, maxBuffer: 10 * 1024 * 1024 });
        destructive.push({ schema: obj.schema, name: obj.name, type: obj.type });
        const dropStmt = `DROP VIEW IF EXISTS ${qualifiedName(obj.schema, obj.name)};`;
        parts.push(`-- ${obj.schema}.${obj.name}\n${destructiveWarning(obj.type)}\n${dropStmt}\n${stripPgDumpNoise(stdout)}`);
      } else {
        // Tables: pg_dump reconstructs columns, constraints, indexes, and
        // defaults accurately. Non-destructive by request — CREATE TABLE IF
        // NOT EXISTS rather than a drop, so re-running this never touches
        // existing data.
        const { stdout } = await execFileAsync("pg_dump", [
          "--schema-only", "--no-owner", "--no-privileges",
          "-h", host, "-p", String(port), "-U", user, "-d", dbName,
          "-t", qualifiedName(obj.schema, obj.name),
        ], { env: { ...process.env, PGPASSWORD: password }, maxBuffer: 10 * 1024 * 1024 });
        const ddl = stripPgDumpNoise(stdout).replace(/^CREATE TABLE /m, "CREATE TABLE IF NOT EXISTS ");
        parts.push(`-- ${obj.schema}.${obj.name}\n${ddl}`);
      }
    }

    res.json({ sql: parts.join("\n\n"), destructive });
  } catch (err) {
    res.status(statusForError(err)).json({ error: err.message });
  }
});
