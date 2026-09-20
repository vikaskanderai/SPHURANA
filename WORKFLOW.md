# How Sphurana actually works

A map of what happens end-to-end, so you don't have to reread the source to remember. See [README.md](README.md) for setup and local development, and [DEPLOYMENT.md](DEPLOYMENT.md) for running it on a real host.

## Architecture

```mermaid
flowchart LR
    Browser["Browser<br/>(React app, :5173)"] -- "fetch /api/*<br/>(Vite proxy)" --> API["Express API<br/>(:4000)"]
    API -- "session cookie" --> Session["express-session<br/>(in-memory)"]
    API -- "per-session Pool lookup" --> Store["connectionStore.js<br/>(in-memory Map)"]
    Store -- "pg.Pool" --> PG[("Target Postgres")]
```

The frontend never talks to Postgres directly — it can't; browsers can't open raw TCP sockets. Every database operation goes: browser → Express route → a `pg.Pool` held server-side → Postgres.

## Session lifecycle

1. **Login** (`POST /api/auth/login`, [auth.js](server/routes/auth.js)) resolves the submitted credentials to one of two fixed accounts ([roles.js](server/roles.js)) and sets `req.session.user` and `req.session.role`. This is a session for *the Sphurana app itself* — separate from any Postgres connection.
2. **Connect** (`POST /api/db/connect`, [db.js](server/routes/db.js)) opens a real `pg.Pool` to whatever host/port/database/user was entered, runs `SELECT 1` to confirm it works, then stores the pool in [connectionStore.js](server/connectionStore.js) keyed by `req.sessionID` under the name `"primary"`.
3. **Every subsequent request** (Activity Monitor polls, etc.) looks up that same session's `"primary"` pool and reuses it — no new connection per request.
4. **Sign out** (`POST /api/auth/logout`) destroys the session *and* calls `closeAllConnections`, which calls `pool.end()` on everything stored for that session. Nothing is left dangling on the Postgres server afterward (verified — see below).

Why the pool isn't just "in the session": `express-session` serializes session data (to memory/a store); a live `pg.Pool` object with open sockets can't be serialized. So it lives in a plain `Map` in `connectionStore.js`, addressed by session ID, alongside the (serializable) session cookie that identifies which entry belongs to which browser.

**Infrastructure protecting this flow**: Login attempts are throttled per IP by queueing rather than refusing, so valid credentials are never turned away ([loginLockout.js](server/loginLockout.js)); concurrent logged-in sessions are capped ([activeSessions.js](server/activeSessions.js)) and so is the total number of Postgres backends held across all of them ([connectionStore.js](server/connectionStore.js)); the app refuses to start without required env vars ([requireEnv.js](server/requireEnv.js)); and stale/orphaned pools are periodically cleaned up ([connectionPoolWatchdog.js](server/connectionPoolWatchdog.js)). See [Infrastructure modules](#infrastructure-modules-stability-and-security) below for details.

## Activity Monitor data flow

```mermaid
sequenceDiagram
    participant UI as ActivityModule.jsx
    participant API as /api/activity
    participant PG as pg_stat_activity

    loop every 2s while "monitoring"
        UI->>API: GET /api/activity
        API->>PG: SELECT ... WHERE backend_type='client backend'
        PG-->>API: raw rows (state, wait_event, query, ...)
        API->>API: derive active/waiting/idletx/idle
        API-->>UI: shaped rows
    end
    UI->>API: POST /api/activity/:pid/terminate
    API->>PG: SELECT pg_terminate_backend(pid)
```

**What this shows:** a live snapshot of what's happening on the server *right now* — one row per connected client backend, refreshed every 2 seconds.

**What it doesn't show:** history. `pg_stat_activity.query` only ever holds a backend's *most recently executed* statement — Postgres overwrites it on every new query, there's no buffer. Combined with the 2-second poll interval, fast queries between polls can be missed entirely. This is why the real-time query log stream (below) exists as a separate feature — it's the answer to "what actually ran," not "what's running now."

The `state` badge shown in the UI isn't a raw Postgres column — it's derived: a session blocked on a lock still reports `state = 'active'` from Postgres's own point of view, so the query explicitly checks `wait_event_type = 'Lock'` and overrides the badge to `waiting`. See the `CASE` logic in [activity.js](server/routes/activity.js) for the full mapping.

## Feature status

| Feature | Status | Notes |
|---|---|---|
| Login | Real | Two fixed accounts (`Sphurana_dev`, `Sphurana_app`), passwords from `.env`, session-based |
| Access Control | Real | Developer-only screen; grants `Sphurana_app` per-screen access, enforced server-side per route (see below) |
| Connect — Manual entry | Real | Actually tests/opens a `pg.Pool` |
| Connect — Scan network | Real | Real TCP sweep of the local subnet(s) + Postgres handshake verification (see below) |
| Activity Monitor — live sessions | Real | Polls `pg_stat_activity`, real kill button |
| Activity Monitor — query log stream | Real | Tails the Postgres log file directly (see below) — captures full query history, not just a snapshot |
| Script Generator | Real | Real schema browsing + `pg_dump`/`pg_get_functiondef` DDL generation (see below) |
| Schema Diff | Real | Compares two independently-connected databases and generates a real migration script (see below) |

## Network scanning (real subnet discovery)

`POST /api/network/scan` ([networkScan.js](server/networkScan.js), [routes/networkScan.js](server/routes/networkScan.js)) does a genuine two-stage discovery, not a lookup against a fixed list:

1. **Enumerate local subnets** — `os.networkInterfaces()`, filtered to non-internal IPv4 interfaces, each turned into its usable host range (network/broadcast addresses excluded) from the real netmask. Capped at 1024 hosts per interface as a safety net against an unexpectedly large reported netmask.
2. **Stage 1 — raw TCP sweep**: a plain `net.Socket` connect attempt against every (host, port) pair in range, 40 at a time, 300ms timeout each. This only proves *something* is listening on that port — for a /24 across the default 4 ports it finishes in a few seconds. Ports default to `[5432, 5433, 5434, 5435]` ([DEFAULT_PORTS](server/networkScan.js)), not just 5432 — two Postgres instances can't share a port, so multiple local instances (different major versions, a Dockerized one next to a native one, etc.) are common and each needs its own. Missing this exact scenario was a real bug: a second local instance on 5433 was invisible until the scanner checked more than one port.
3. **Stage 2 — Postgres verification**: only the (typically tiny) set of hosts with the port open get a real connection attempt with bogus credentials. A genuine Postgres server replies with a specific wire-protocol authentication error (a 5-character SQLSTATE code, e.g. `28P01` "password authentication failed"); anything else — a web server, some other TCP service, a stale connection that just accepted and went silent — doesn't produce one and gets excluded. A reverse DNS lookup (best-effort, `null` if there's no PTR record) supplies a friendly hostname where available.

**A real bug found while building this**: the bogus password used for stage 2 was initially an empty string. `pg`'s own SASL/SCRAM client rejects an empty password *locally* before ever contacting the server, so every real Postgres server was being misclassified as "not confirmed" — the opposite of a false positive, a false *negative* that would have silently hidden every genuine hit. Fixed by using a non-empty (still-bogus) password so the handshake actually reaches the server and gets a real SQLSTATE back.

**Why stage 2 needs its own timeout, separate from `connectionTimeoutMillis`**: that option only bounds the initial TCP connect. A service that accepts the connection but never sends a valid reply (rather than actively refusing or resetting it) can hang past that point waiting for a handshake that will never come. Stage 2 wraps the whole verification in `Promise.race` against a hard timeout for this reason.

**The scanning machine's own instance is included, deliberately, two ways**: the subnet sweep no longer skips our own LAN IP (a Postgres bound to `0.0.0.0` is genuinely reachable there, same as from any other host), and `127.0.0.1` is checked as an explicit extra target regardless of subnet enumeration. That second one matters more than it looks — a Postgres bound only to `listen_addresses = 'localhost'` (a very common default for a dev instance running on the same machine as Sphurana) is *never* reachable via a LAN sweep at all, only via the loopback address directly, and the loopback network interface has no meaningful "subnet" to enumerate the normal way. An earlier version of this excluded both, on the reasoning that matching yourself is just noise — that was wrong: it made "the Postgres running right here" invisible to the one tool meant to find it.

**But showing both hits for the same local port is confusing, not useful** — `127.0.0.1:5432` and `10.117.251.220:5432` (when both resolve to the scanning machine) are the same physical server, and a discovery list showing "two servers" that turn out to be one is worse than the invisibility problem above. `getOwnIPv4Addresses()` identifies which discovered hosts are the scanning machine's own interfaces; when a LAN hit and a loopback hit exist for the same port, only the LAN one survives (it additionally proves the server is reachable from *other* machines, which loopback alone doesn't) and its `hostname` gets `(this machine)` appended so it's unambiguous. If only the loopback hit exists — Postgres bound to localhost only — that one stays, since it's the only way in, not a redundant duplicate of anything.

## Query log streaming (real query history)

Unlike the live-sessions view, this captures *every* statement that runs, by turning on Postgres's own statement logging and tailing the log file — the same approach the original Sphurana prototype used.

```mermaid
sequenceDiagram
    participant UI as Query Log panel
    participant API as /api/logstream
    participant PG as Postgres

    UI->>API: POST /start
    API->>PG: snapshot current log_min_duration_statement / log_line_prefix / logging_collector
    API->>PG: ALTER SYSTEM SET log_min_duration_statement=0, log_line_prefix=... ; SELECT pg_reload_conf()
    alt logging_collector was off
        API-->>UI: needsRestart: true
        Note over API,PG: logging_collector only takes effect after a restart
        loop until restart detected
            UI->>API: GET /status
            API->>PG: has pg_postmaster_start_time() changed?
        end
    end
    API-->>UI: active, streaming started
    loop every ~1s while active
        UI->>API: GET /poll
        API->>PG: pg_read_binary_file(current log file, since last offset)
        API->>API: parse new complete lines, reconstruct multi-line statements, drop this connection's own queries
        API-->>UI: new query entries
    end
    UI->>API: POST /stop
    API->>PG: restore original log_min_duration_statement / log_line_prefix ; pg_reload_conf()
```

**Why this needs superuser**: reading the log file via SQL (`pg_read_binary_file`, `pg_ls_logdir`) and changing server-wide logging settings (`ALTER SYSTEM`) both require superuser privileges — there's no reading around this.

**Why this matters if the target database is shared with another app**: `log_min_duration_statement = 0` logs *every* query on the whole server, not just the ones Sphurana's own connection runs. While streaming is active, anything the other app does against the same database gets logged too, adding I/O overhead and log volume for as long as the stream runs. Settings are restored automatically on Stop, and an inactivity watchdog auto-stops (and restores) after 10 minutes of no activity so a forgotten tab doesn't leave logging cranked up indefinitely.

**Multi-session coordination**: If two Sphurana sessions connect to the *same* Postgres server and both activate query log streaming, the instance-wide `log_min_duration_statement` setting is shared — the naive approach (each session records its own "original" value and restores it on stop) breaks if one session stops before the other. [logStreamTargets.js](server/logStreamTargets.js) tracks which sessions own each target server and only restores the original settings when the *last* session releases it. See [logStreamTargets.js](#logstreamtargetsjs--multi-session-logging-coordination) in Infrastructure modules below.

If the app crashes outright without stopping cleanly, run:

```bash
npm run cleanup
```

which connects with credentials you provide and force-resets the logging settings, independent of whether the app is even running. Note it resets to Postgres's stock defaults, not necessarily whatever custom values a deployment had before Sphurana touched them — only a clean `/stop` (not a killed process) restores the *actual* prior values.

**Echo prevention**: with `log_min_duration_statement = 0`, Sphurana's *own* queries get logged too — the Activity Monitor's 2-second `pg_stat_activity` poll, connection checks, and the log-stream's own file reads. Left unfiltered, the query log fills with the tool watching itself.

Two layers handle this, and the first is the one that matters:

1. **Tagging** — every internal query is prefixed with the SQL comment `/* sphurana:internal */` (see [internalQueryTag.js](server/internalQueryTag.js)). Postgres logs comments verbatim as part of the statement text, so the poll filters on it. This works no matter *which* pooled connection issues the query.
2. **PID matching** — the log stream's dedicated connection records its own backend PID at start and filters that too.

PID matching alone is not enough, and this was a real bug: the Activity Monitor polls through the shared `primary` pool, which can hand out any of up to 5 different connections (each with its own PID), so its polling query never matched the single recorded PID and leaked into the feed. Any *new* internal query added anywhere in the backend must go through `tagInternal()`, or it will show up in users' query logs.

Deliberately **not** tagged: `pg_terminate_backend` (the kill button). Killing a session is a real administrative action a human took, so it stays visible in the log as an audit trail rather than being hidden as housekeeping.

**Extended query protocol**: not every client sends plain SQL text. GUI tools, JDBC, and most drivers' default parameterized-query path (including `pg` itself, e.g. `client.query("SELECT $1", [val])`) use the *extended* protocol, which Postgres logs as three separate records per query — `parse`, `bind`, `execute` — none of which contain a `statement:` line. The parser ([logLineParser.js](server/logLineParser.js)) recognizes `execute` specifically (it's the one that actually ran with real values bound in) and ignores `parse`/`bind` as protocol bookkeeping for the same query, to avoid triplicate entries. A `DETAIL: Parameters: ...` line immediately follows with the actual bound values — the parser folds that in as a second line on the entry rather than dropping it, since "SELECT $1" on its own tells you nothing about what actually ran.

**Final flush on stop**: `/stop` does one last read of any unread bytes before restoring settings and releasing the connection, and returns those entries in its response. Without it, anything logged between the last 1-second poll and the Stop click would be lost from the display even though it's sitting in the log file.

**A gotcha worth remembering**: `pg` returns Postgres `bigint` columns (like a file's byte size) as JavaScript *strings*, not numbers — to avoid silent precision loss on huge values. The poll offset tracking compares two such sizes to decide whether there's new data to read; comparing them as strings instead of numbers works by accident for a while (leading digits happen to agree) and then silently breaks forever the first time the byte count crosses a power-of-10 boundary (`"100294" <= "99110"` is `true` under string comparison, since `'1' < '9'`), because it never trips an error — it just quietly stops finding anything new. Any code touching a `bigint`-typed Postgres value must `Number(...)` it before comparing.

## Script Generator (real schema browsing + DDL generation)

```mermaid
sequenceDiagram
    participant UI as ScriptGenModule.jsx
    participant API as /api/schema
    participant Conn as schemaConnections.js
    participant PG as Target Postgres

    UI->>API: GET /db/databases
    API->>PG: SELECT datname FROM pg_database
    UI->>API: GET /schema/tree?db=<selected>
    API->>Conn: getPoolForDatabase(sessionId, db)
    Conn-->>API: pool (primary, or a cached/new one for that db)
    API->>PG: information_schema.tables / .views, pg_proc+pg_namespace
    API-->>UI: {schema: {tables, views, functions}}
    UI->>UI: user checks objects, clicks Generate
    UI->>API: POST /schema/ddl {db, objects}
    loop each selected object
        alt table or view
            API->>PG: pg_dump --schema-only -t schema.table (subprocess)
        else function
            API->>PG: SELECT pg_get_functiondef(oid)
        end
    end
    API-->>UI: concatenated SQL
```

**Why this needs its own connection-per-database layer, unlike Activity Monitor**: `pg_stat_activity` is instance-wide — one connection sees every database's sessions. Schema objects are not: Postgres has no cross-database queries, so browsing `postgres`'s tables while connected to `sphurana_test` requires an actual separate connection to `postgres`. [schemaConnections.js](server/schemaConnections.js)'s `getPoolForDatabase()` handles this: if the requested database matches the primary connection's own database, it reuses that pool directly; otherwise it opens (and caches, keyed `schema:<dbname>`) a small extra pool to the same host/user/password, just pointed at the other database. These extra pools are cheap (`max: 3`) and are torn down automatically whenever the primary connection changes or disconnects ([db.js](server/routes/db.js)'s `closeSchemaConnectionsIfPrimary`) — they're only ever meaningful alongside the primary connection they were derived from.

**The object tree has two levels, schema → category**, not just a flat list per schema. `/schema/tree` groups everything into six fixed categories per schema — tables, views, functions, stored procedures, data types, indexes — and a category is only rendered if it actually has objects in it, so a schema with no procedures never shows an empty "Stored Procedures" row. The sidebar also has a live text filter: typing narrows every category to names containing the term (case-insensitive) and force-expands whatever still matches, across all schemas at once, which matters once a schema has hundreds of tables.

**Why DDL generation branches by object type rather than using one universal method**:
- **Tables/views** shell out to `pg_dump --schema-only -t "schema"."table"`. Reconstructing exact DDL (column types, defaults, sequences, constraints, indexes, in the right order) from `information_schema`/`pg_catalog` by hand is a well-known trap — it's easy to get something *close* but subtly wrong, and `pg_dump` already solves it correctly. [routes/schema.js](server/routes/schema.js) invokes it via `execFile` (never `exec`, args passed as an array — no shell, no injection surface), password via the `PGPASSWORD` env var rather than a CLI argument (a `-p mypassword`-style flag would be visible to any other user on the box via `ps aux`).
- **Functions and stored procedures** both resolve through `pg_get_functiondef(oid)` — a single Postgres builtin that returns the complete `CREATE OR REPLACE FUNCTION/PROCEDURE ...` text directly (it's handled both prokinds identically since PG11), so no subprocess is needed for either.
- **Indexes** read `pg_indexes.indexdef` directly — Postgres already stores the exact `CREATE INDEX ...` statement for every index, so this is a plain lookup, no reconstruction at all.
- **Data types** (enums, domains, and standalone composite types created via `CREATE TYPE ... AS (...)`) have no single builtin equivalent to `pg_get_functiondef`, so [routes/schema.js](server/routes/schema.js) branches on `pg_type.typtype` in one query: enums rebuild `CREATE TYPE ... AS ENUM (...)` from `pg_enum`, domains rebuild `CREATE DOMAIN ... AS <base type> [NOT NULL] [DEFAULT ...]` from `pg_type`'s own columns, and composites rebuild `CREATE TYPE ... AS (...)` from `pg_attribute`. The type listing query itself has to filter out one trap: Postgres implicitly creates a composite type behind *every* table and view, so a naive `typtype = 'c'` filter would list every table twice, once as a table and once as a "type" — it only counts a composite type when its backing relation (`pg_class.relkind`) is `'c'` (a standalone type), not `'r'`/`'v'` (an actual table/view).

**`stripPgDumpNoise()`**: raw `pg_dump` output includes header comments, `SET` statements, a `search_path` restore line meant for a full restore pipeline, and — on newer `pg_dump` versions — `\restrict`/`\unrestrict` psql meta-commands wrapping the whole dump. None of this is DDL a user would want in a one-object script, so it's filtered out.

## Schema Diff (real cross-server comparison + migration script)

```mermaid
sequenceDiagram
    participant UI as SchemaDiffModule.jsx
    participant Conn as ConnCard.jsx (×2)
    participant API as /api/diff
    participant SrcPG as Source Postgres
    participant TgtPG as Target Postgres

    Conn->>API: POST /db/test (validate source creds)
    Conn->>API: POST /db/test (validate target creds)
    UI->>API: POST /diff/compare {source, target}
    API->>SrcPG: open ad-hoc pool, fetch full schema
    API->>TgtPG: open ad-hoc pool, fetch full schema
    API->>API: diff tables & everything else; sort migration order
    API-->>UI: {diffs: [...], migrationSql}
    API->>SrcPG: pool.end()
    API->>TgtPG: pool.end()
```

**Why source and target are two completely separate, ad-hoc connections, unlike everything else in the app**: every other feature operates on *the* connection the session already opened via `/db/connect` (the `primary` pool, or a `schema:*` pool derived from it — same server, same credentials). Schema Diff exists specifically to compare **two arbitrary, possibly unrelated servers** — a laptop's local dev database against a client's staging server, for instance — so it can't reuse that machinery at all. [routes/schemaDiff.js](server/routes/schemaDiff.js) opens two brand-new `pg.Pool`s directly from whatever credentials [ConnCard.jsx](src/components/ConnCard.jsx) collected, uses them for exactly one comparison, and closes both in a `finally` block regardless of success or failure — nothing here is ever written to `connectionStore`. `ConnCard`'s "Connect" button itself just calls the already-existing `POST /db/test` (the same one-off credential check Manual Entry uses) to validate before handing the form data up to `SchemaDiffModule`; the password never leaves the browser except inside the `/db/test` and `/diff/compare` request bodies themselves.

**How the actual diff is computed**: `fetchFullSchema()` runs one query per object category (tables+columns, views, functions/procedures, types, indexes) against each side — all from `pg_catalog` directly rather than `information_schema`, and all computing full definitions inline (`pg_get_viewdef`, `pg_get_functiondef`, the same enum/domain/composite `CASE` query Script Generator uses) so there's no N+1 lookup per object. Every object category is then keyed by `schema.name` and compared as a set: exists only in target → **added**; exists only in source → **removed**; exists in both → compare definitions and mark **modified** only if they actually differ.

**Tables get a real column-level diff, not just a text comparison**: `diffTableColumns()` compares each column's type (`format_type`), nullability, and default individually and emits one `ALTER TABLE ... ALTER COLUMN` line per actual difference (only the columns that changed, not the whole table) — this is what caught, in testing, a dropped `DEFAULT nextval(...)` on a bigint `id` column that two otherwise-similar `accounts` tables disagreed on, alongside an added column and a relaxed `NOT NULL`. This column-level diff is what drives the migration script's `ALTER TABLE` statements. A brand-new table (only in target) instead gets a full `pg_dump`-generated `CREATE TABLE` for both the script and the display — the same reasoning as Script Generator: reconstructing constraints/sequences by hand from catalog tables is a trap `pg_dump` already solves correctly.

**Everything else — views, functions, procedures, types, indexes — diffs by definition text**, using the exact same drop-then-create convention Script Generator applies when *you* mark something as changed: `DROP VIEW`/`DROP ROUTINE`/`DROP TYPE`/`DROP INDEX ... IF EXISTS` followed by the target's `CREATE`.

**The migration `sql` and the on-screen diff `lines` are deliberately two different things, computed from two different sources**: the migration script always uses the lean, minimal statement for each change (an `ALTER TABLE` per changed column, a bare `DROP ... IF EXISTS`) — that's genuinely all that's needed to apply the change. But showing a user only a one-line `DROP FUNCTION ...` for a "removed" object, or only the changed columns for a "modified" table with no surrounding context, makes it hard to actually *see* what's being lost or changed. So the `lines` field used for display is built separately: for views/functions/procedures/types/indexes it's always the object's full definition (target's for added, source's for removed, both diffed via a small LCS line-diff (`diffLines()`) for modified); for tables specifically, [routes/schemaDiff.js](server/routes/schemaDiff.js)'s `dumpTableDDL()` runs `pg_dump` against *whichever side(s) the table exists on* — including both sides for a modified table — purely to build a full-context, constraint-and-all side-by-side view, with the lean `ALTER` statements still going into the actual script. If a `pg_dump` call fails (e.g. a permissions issue on one side), display quietly falls back to the column-only diff rather than failing the whole comparison.

**The UI groups results into New/Modified/Deleted sections** (`SchemaDiffModule.jsx`) rather than one flat list, with objects inside each section kept in the same `DataType → Table → Index → View → Function → Stored Procedure` order the backend already sorts `diffs` into — no separate frontend sort needed, just a `filter()` per section. Selecting an object renders `buildSideBySide()`'s pairing of the unified diff into two columns: a run of consecutive removed lines immediately followed by a run of added lines gets matched up index-by-index onto the same rows (padding the shorter side with an empty, unnumbered cell) so a changed line and its replacement land side by side instead of just appearing one after the other — the same visual idea as SSDT/dbForge-style schema compare tools, built from the existing unified-diff data with no extra backend round trip.

**Migration script ordering**: dependencies aren't tracked for real (no foreign-key/view-dependency graph), but a reasonable convention is applied — all **removals** happen first, in *reverse* dependency order (procedure → function → view → index → table → type, so nothing gets dropped while something still depends on it), then all **modifications**, then all **additions** in forward dependency order (type → table → index → view → function → procedure, so e.g. a new table's indexes are created after the table itself). This is the same category ordering Script Generator already uses for its own DDL output, just mirrored for the drop phase.

**A genuine limitation worth knowing**: even though the side-by-side *display* for tables now uses full `pg_dump` DDL (so a constraint or FK difference is visible to the eye), the generated migration **script** for a modified table still only contains column-level `ALTER` statements — constraint/FK changes are visible but not yet auto-generated into runnable SQL. Extending this would mean diffing `pg_constraint` the same way columns are diffed now and emitting `ADD`/`DROP CONSTRAINT` statements; not done yet since it wasn't asked for.

## Infrastructure modules (stability and security)

A set of small, purpose-built modules handles the cross-cutting concerns — who may see what, what the app refuses to start without, what it refuses to let a client do, and what it cleans up behind itself. Almost none of them implement a user-facing feature, but all of them are load-bearing for reliable, safe operation. They have no external dependencies (by design) and are extensively unit-tested.

### `roles.js` / `screenAccess.js` — Two accounts, and who sees what

Sphurana has exactly two accounts — `Sphurana_dev` (developer) and `Sphurana_app` (application engineer) — whose **usernames are fixed in code**, with only the passwords configurable. That's deliberate rather than incidental: the entire access model keys off *which* of the two you are, so a deployment that could rename or add accounts would be one where "developer" no longer reliably means developer.

`screenAccess.js` stores which screens `Sphurana_app` may see. Three decisions inside it are worth the words:

**It's a JSON file, not a database row.** Sphurana has no database of its own — it connects to whichever Postgres you point it at, and those are the servers being operated *on*, not a place to keep the console's own configuration. A file next to `.env` is the same trust boundary as the passwords already sitting there. It's written atomically (temp file, then rename) so an interrupted write can't leave a truncated file that the next startup reads as "nothing configured" — which would be a silent lockout.

**It fails closed.** Missing file, malformed JSON, unexpected shape: all fall back to *no access*, never to open. Unknown screen ids are dropped rather than rejected, so a config file that outlives a rename or removal of a screen still loads instead of becoming unreadable.

**The developer's access isn't stored at all.** `screensForRole` returns everything for the developer by construction, so there is no configuration — valid or corrupt — that can lock the only account able to *edit* configurations out of doing so.

**Enforcement is server-side, per route.** `requireScreen(id)` in [auth.js](server/routes/auth.js) gates each feature router in `index.js`; the sidebar only decides what's convenient to click. An ungranted screen's endpoints return `403` whether or not the browser ever showed a button, and `/api/db` and `/api/network/scan` are gated with `requireAnyScreen` instead of a specific screen, because connecting (and scanning to find something to connect to) is a prerequisite for *whichever* screen an account was granted. That was originally implemented as no gate at all, which was a real hole: an Application Engineer granted **nothing** could still sweep the LAN for Postgres servers and enumerate every database on whatever it connected to, while the UI told them — and the developer configuring them — that they had no access. An account with zero screens has nothing to prepare *for*, so the prerequisite is meaningless to it and is refused. Permissions are resolved per request rather than captured at login, so a revocation bites immediately instead of at the engineer's next sign-in.

Query Log is a separate grant from Activity Monitor despite sharing a tab strip: the live view reads `pg_stat_activity`, while starting the log runs `ALTER SYSTEM` against instance-wide settings and needs superuser. Bundling them would mean granting one silently granted the other.

### `requireEnv.js` — Startup validation

At startup (called from `server/index.js`), validates that three required environment variables are present: `SESSION_SECRET`, `SPHURANA_DEV_PASSWORD`, and `SPHURANA_APP_PASSWORD`. Both account passwords are required, not just one — setting only the developer's would leave `Sphurana_app` unreachable with no error anywhere, which looks like a bug in login rather than a missing line in `.env`. If any are missing, the process refuses to start with a loud error message naming what's missing.

**Why this matters:** an incomplete `.env` used to silently fall back to defaults (empty `SESSION_SECRET`, `undefined` user/password), which meant login would mysteriously fail or — worse — the app would run on a weak shared secret for months before anyone noticed. Failing at *startup* means a broken configuration is discovered immediately.


**Numeric settings are validated too, and the ordering matters.** The optional caps and ports (`SPHURANA_MAX_SESSIONS`, `SPHURANA_MAX_BACKENDS`, `PORT`, `API_PORT`) are read by the modules that use them, which happens at *import* time — before `requireEnvOrExit()` gets a chance to run, since imports are evaluated first. So those modules can't throw on a bad value without producing a stack trace instead of a message, and they can't return an invalid one without it resurfacing later as something cryptic and far away. They parse via [envNumbers.js](server/envNumbers.js), fall back to their default, and record the problem; `requireEnvOrExit` reports everything recorded and exits.

The ports are the exception to "already recorded by now": they're read fresh on every call so Vite's proxy target and the server's listen port can't drift apart, so `requireEnvOrExit` probes them explicitly. Without that, a bad `PORT` would slip past validation and surface as a `RangeError` out of `app.listen()`.

**Why `Number(x) || default` was wrong**, in five places: `0` is falsy so an explicit zero silently became the default with no signal it had been ignored; garbage parsed to `NaN` and propagated through arithmetic (`NaN + 1000`) to fail much later; and nothing checked range or integrality, so a negative session cap turned the eviction loop into a crash on the first login, and a `PORT` in the top 1000 of the valid range produced an API port above 65535 that Node rejected at `listen()`.

### `devPorts.js` — One source of truth for the dev ports

Lives at the repo root, not under `server/`, because [vite.config.js](vite.config.js) imports it as well as [server/index.js](server/index.js). Vite proxies `/api` to the backend, so the two have to agree on a port number; deriving both from one input is what makes disagreeing impossible. A plain `npm run dev` gets the unchanged 5173 / 4000.

**What `PORT` is for**: running a second checkout beside one that already holds the defaults. Setting it moves the web port, and the API port is then derived from it (`PORT + 1000`) rather than read from config.

**Why `PORT` has to be consulted before `API_PORT`, not after** — this was a real bug, and the asymmetry causing it is easy to miss: `server/index.js` loads `.env` (which usually sets `API_PORT`) and `vite.config.js` does not. So when the lookup checked `API_PORT` first, the server saw it and listened there while Vite fell through to the derived port and proxied somewhere else — every request 502'd, from a config file only one of the two processes had read. Deriving from `PORT` first means both sides compute the same answer from the same visible input.

**Why the offset goes downward near the ceiling**: `PORT + 1000` runs off the end of the port range for any `PORT` in the top 1000 of it — `PORT=65000` produced 66000, which isn't a port, and which Node rejects at `listen()` with a `RangeError` pointing nowhere near the setting responsible. Above 64535 the offset is applied downward instead; that branch can't underflow, since it only triggers well above 1000.

### `loginLockout.js` — Brute-force protection

An in-memory, per-client-IP throttle on login attempts. The account set is fixed and tiny (see `roles.js`), so per-IP tracking is sufficient — per-username tracking would add nothing.

**It queues; it does not lock out.** This is the central design decision, and it exists because of a specific failure mode. With exactly one account, *any* throttle that refuses an attempt also refuses the real operator: a third party who never guesses the password correctly can still make valid credentials come back as an error, just by failing a few times from the same apparent IP. Two earlier versions of this module both had that property — first a flat 5-minute hard lockout, then a shorter exponential one — differing only in how long the operator stayed shut out.

**Implementation**: each attempt *reserves the next evaluation slot* for its IP, waits for it, and is then genuinely evaluated. So a correct password always succeeds; it may just arrive late. The first 3 failures cost no wait at all (typos shouldn't be punished), after which the spacing between an IP's attempts doubles — 1s, 2s, 4s … capped at 30s.

Rate limiting survives precisely because slots are *reserved*, not merely measured: firing a thousand guesses concurrently buys an attacker nothing, because each one claims its own later slot rather than all reading "it's clear now" and evaluating together. The only request still turned away outright is one arriving when that IP's queue is already deeper than 30s — genuine flooding — and that backlog drains on its own rather than being re-armed by each new failure. A periodic sweep clears entries for IPs that never return, so the `Map` can't grow unbounded on a long-running process.

**What it doesn't protect against**: this is not a distributed rate-limit across multiple attacker IPs, and it's not hardened against IP spoofing (though `trust proxy` is deliberately scoped to `loopback` so only a local proxy hop — Vite's dev proxy — can set `X-Forwarded-For`). For hostile networks, deploy behind a reverse proxy or WAF layer. This is per-process, per-machine — if you scale Sphurana across multiple nodes, each one throttles independently.

### `activeSessions.js` — Concurrent session cap

Tracks which sessions are currently logged in and caps how many may exist at once, **per account** (`SPHURANA_MAX_SESSIONS`, default 10).

**Why this matters**: there is one shared credential, and nothing previously limited how many sessions it could create — 120 logins produced 120 live sessions, all accepted. That matters twice over. It is the multiplier that turns a *per-session* connection cap into no cap at all (see `connectionStore.js` below), and `express-session`'s `MemoryStore` — which this app uses, and which is explicitly documented as leaking rather than being production-grade — grows alongside it. Capping concurrent sessions bounds both, and is what makes `MemoryStore` defensible here: its documented failure mode is unbounded growth, and this removes the "unbounded" part. A real session store would still be the right call if Sphurana ever ran multi-process, since `MemoryStore` is per-process.

**It evicts, rather than refusing.** Refusing a *new* login at the cap would lock the real operator out of a fresh browser until old sessions aged out on their own — the same "a throttle that denies the only account" shape that `loginLockout.js` exists to avoid. Instead the stalest session is evicted, which can only ever log out an older session belonging to the same account.

**The cap is per role, not one shared pool.** With a single credential a shared pool was harmless — evicting always logged out the same person. With a developer and an application engineer they're two different people, and a shared pool would mean the developer opening enough tabs silently signs the application engineer out mid-task, and vice versa: one person's browsing habits terminating another's session, for no reason either could see. Separate pools mean each account's limit is its own business. The total is still bounded (roles x cap), and `connectionStore.js`'s global backend cap is what actually protects Postgres either way. Eviction runs the same teardown as `/logout`: stop the log stream first (it holds a checked-out client, and `pool.end()` would otherwise hang waiting on it), then close the session's pools, then destroy the stored session so its cookie stops working.

### `connectionStore.js` — Connection caps

Beyond holding each session's live `pg.Pool` objects, `connectionStore` enforces two limits, and the distinction between them matters.

`MAX_CONNECTIONS_PER_SESSION` (10) bounds a single session. On its own it bounds *nothing about the server*: `/db/connect` lets a client name each connection arbitrarily, and Schema Diff / Script Generator open another pool per distinct database browsed, so with no limit on concurrent sessions, N sessions × 10 pools still exhausts the target. That was reproduced against a real Postgres with `max_connections=50`, where 9 concurrent sessions drove it to `FATAL: sorry, too many clients already` and locked an unrelated `psql` out of the database entirely. Sphurana staying up while making the database unusable for everyone else is not an acceptable failure mode for an ops console.

`MAX_TOTAL_BACKENDS` (`SPHURANA_MAX_BACKENDS`, default 40) is therefore the bound that actually matters, and it is counted in **backends, not pools** — a pool is up to its `max` connections, not one, and the primary pool (`max: 5`) and per-database schema pools (`max: 3`) differ. A pool that declares no `max` is charged pg's default of 10 rather than 1, since undercounting would defeat the cap. Replacing an existing connection name is charged only the *net* change, so reconnecting `primary` at the cap still works. The default leaves headroom under a stock `max_connections` of 100 while still allowing several concurrent operators.

### `connectionPoolWatchdog.js` — Session cleanup

Every 5 minutes, sweeps through all sessions in the session store (managed by `express-session`). For each session that no longer exists in the session store but still has a live `pg.Pool` in `connectionStore`, closes the pool and cleans up the stale entry.

**Why this is necessary**: when a session expires or is deleted (e.g. a browser tab is closed, a user logs out), the session cookie is removed from the session store, but the live `pg.Pool` stored separately in `connectionStore` persists unless something explicitly cleans it up. Without this watchdog, a long-running process could accumulate orphaned pools over time — each one holding open connections to Postgres, even though no one is using them anymore. This wastes memory and server resources.

**How it works**: `sweepOnce()` queries the session store's internal state, gets the list of valid session IDs, compares it against the IDs currently tracked in `connectionStore.js`'s in-memory Map, and closes any pools whose session has disappeared. The cleanup is `await`ed, so a caller awaiting the sweep knows cleanup actually finished, not just "started" — errors in one session's cleanup can't silently vanish.

### `logStreamTargets.js` — Multi-session logging coordination

When the Query Log stream is active, it changes instance-wide Postgres settings: `log_min_duration_statement`, `log_line_prefix`, and `logging_collector` (the latter only effective after a full restart, but detected/tracked nonetheless). These are *not* per-connection or per-session settings — any connection to the server sees them.

If two Sphurana sessions are connected to the same Postgres server and both activate the query log stream, naively running `ALTER SYSTEM SET` twice and then `pg_reload_conf()` twice doesn't fail, but whichever session calls `/stop` first will restore `log_min_duration_statement` to its original (off) state *even while the other session is still streaming and relying on it being on* — silently breaking that other session's stream.

**The fix**: `logStreamTargets` tracks which sessions currently own each target server (identified by Postgres's `system_identifier` rather than host:port, so it's stable across replica failovers or DNS changes). When a session activates logging on a server for the first time, it records the original settings. Subsequent sessions using the same server increment a "session count" for that target instead of recording their own baseline. Only when the last session releases that target (calls `/stop`) are the original settings restored.

**Implementation**: keyed by `system_identifier` (from `pg_control_system()`, a value fixed at `initdb` time and unchanged across restarts), each entry tracks:
- `originalSettings` — the baseline before Sphurana touched anything
- `sessionIds` — the set of sessions currently streaming against this target

When a session stops or is cleaned up by the watchdog, it's removed from `sessionIds`. If the set becomes empty, the original settings are restored and the entry itself is deleted.

### `pgIdent.js` — Safe SQL identifier quoting

Exports two functions:
- `quoteIdent(name)` — wraps a single identifier in double quotes, doubling any embedded quotes (Postgres's own rule)
- `qualifiedName(schema, name)` — returns `schema.name` with both parts quoted

**Why this is needed**: when generating DDL (script exports, schema diffs, migrations), an object name that legitimately contains a quote character (rare but legal in Postgres) would otherwise produce broken SQL. For example:

```sql
DROP TABLE my"table;  -- syntax error, unmatched quote
```

Quoted properly:

```sql
DROP TABLE "my""table";  -- correct
```

**Is this closing an injection hole?** No — the schema and object names come from prior parameterized `SELECT` queries against the catalog. By the time `pgIdent` runs, the name has already been validated to exist in the database. This is defensive programming to ensure legitimate names are rendered correctly, not a security boundary.

**Used in**: Schema Diff when generating migration scripts (`routes/schemaDiff.js`), Script Generator when using `pg_dump`'s `-t` option, and Activity Monitor's kill button (`pg_terminate_backend` takes an `int` PID, not a name, but the principle of quoting names appears elsewhere).

### `validateConnectionParams.js` — Crash guard: malformed connection input

Rejects anything that isn't a plain non-empty string before it can be handed to `new Pool(...)` / `new Client(...)` as a `host`, `database`, `user` or `password`.

**Why this is a crash guard and not just validation**: `pg`'s wire-protocol serializer iterates every connection option and calls `Buffer.byteLength(value)` on it with no type check. Hand it an array or an object and that throws `TypeError [ERR_INVALID_ARG_TYPE]` **synchronously, inside a socket `connect` callback** — which is not inside any promise chain. A `try/catch` around the query doesn't see it. The pool's own `'error'` handler doesn't see it. Node sees an uncaught exception and kills the process, so a single malformed request takes the API down *for every session*, not just the one that sent it. Verified directly against a real `pg.Pool`, with both a `try/catch` and a pool error handler in place — neither caught it.

**Where it runs**: `db.js`'s `/test` and `/connect`, and `schemaDiff.js`'s `/compare`, all of which build a connection config straight from a request body. `assertValidDatabaseName` covers the same hazard for a database name arriving on its own — those are easy to miss, because a query string doesn't look like connection input, yet Express turns a repeated key (`?db=x&db=y`) into an **array** without anyone asking. It's enforced inside `getPoolForDatabase` (`schemaConnections.js`) rather than at each route, since that's the single point every caller's database name funnels through on its way to `pg` — so every current and future caller inherits the check.

A rejected value is reported as a `400`: it's the caller's malformed input, not a server fault.

### `pgErrorGuard.js` — Crash guard: unhandled pg `'error'` events

Attaches an `'error'` listener to every `pg.Pool` and `pg.Client` this app creates, logging the error instead of letting it escape.

**Why this is necessary**: `Pool` and `Client` are Node `EventEmitter`s, and Node's `EventEmitter` contract is that emitting `'error'` with *zero* listeners rethrows it. Postgres can terminate any backend at any time for reasons entirely outside this app's control — a DBA's own `pg_terminate_backend`, an idle-session timeout, a resource limit — and `pg` faithfully surfaces that as an `'error'` event. With no listener, one dropped connection is an uncaught exception that ends the process.

This was not theoretical: terminating one of Sphurana's *own* pooled connections from its Activity Monitor — an ordinary user action, no malformed input involved — reproducibly crashed the entire backend. (Activity Monitor now also filters Sphurana's own connections out of the killable list via `application_name`, so that particular path isn't reachable from the UI any more; the guard remains because every other cause still is.)

**The rule this encodes**: every construction site gets guarded, including ones whose failure looks unreachable. The network scanner's probe client is the clearest case — it dials arbitrary LAN hosts that owe it nothing (firewalls, IDS appliances and printers all routinely accept a connection then reset it), and the timeout race in `verifyPostgres` can abandon that client while it's still live, leaving windows where no pending promise exists to absorb the error. The guard costs one listener; being wrong about reachability costs the whole process.

**Note on log noise**: the guard only fires for errors that would otherwise be uncaught — errors arriving while a `connect()`/`query()` promise is pending are routed into that promise as a normal rejection instead. A full LAN sweep across unreachable and resetting hosts produces zero guard log lines, so this doesn't turn routine scan failures into console spam.
