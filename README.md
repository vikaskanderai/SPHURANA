# SPHURANA

A Postgres operations console for internal use: live session monitoring, DDL script generation, and schema diffing against databases on the office/client network.

Frontend is React + Vite + Tailwind. Backend is Express + `pg`, running as a separate process alongside the frontend dev server. See [WORKFLOW.md](WORKFLOW.md) for how data actually flows through the app and what's real vs. still mocked.

## Prerequisites

- Node.js 22+
- A reachable Postgres instance (local or on the network) to connect to from the app

## Setup

```bash
npm install
cp .env.example .env   # then fill in real values
```

`.env` fields (the first three are **required** — the app will refuse to start without them):

| Variable | Purpose |
|---|---|
| `SPHURANA_DEV_PASSWORD` | Password for the `Sphurana_dev` account (see [Accounts and access](#accounts-and-access)) |
| `SPHURANA_APP_PASSWORD` | Password for the `Sphurana_app` account |
| `SESSION_SECRET` | A long, random string used to cryptographically sign the session cookie. Should be at least 32 bytes of high-entropy data. **Critical:** change this for each deployment; reusing it across deployments compromises session security. |
| `API_PORT` | Backend port (optional, default 4000) |
| `SPHURANA_ACCESS_CONFIG` | Where the screen-access configuration is stored (optional, default `sphurana-access.json` in the working directory). Set this if the app runs somewhere that isn't writable, or whose working directory is wiped on deploy. |
| `SPHURANA_MAX_BACKENDS` | Total Postgres backends held open across all sessions at once (optional, default 40). Counted in backends rather than pools, since one pool holds several. Keep it comfortably under the target server's `max_connections` so other clients still fit. |
| `SPHURANA_MAX_SESSIONS` | How many browsers may be logged in simultaneously **per account** (optional, default 10). Logging in past this evicts that account's stalest session rather than refusing the new login; the two accounts have separate pools, so one never signs the other out. |

The optional numeric settings above are validated at startup. A value that isn't a whole number in range — `0`, `-1`, `2.5`, `garbage` — makes the app **refuse to start**, naming the variable and what was wrong with it. It deliberately doesn't fall back to the default and carry on: silently ignoring a setting is how "I configured it and nothing changed" turns into an afternoon of debugging.

`.env` is git-ignored — it's per-machine, never committed.

## Accounts and access

There are exactly two accounts, and their usernames are **fixed in code** — no others are accepted, and they can't be renamed. Only the passwords are configuration.

| Username | Role | Sees |
|---|---|---|
| `Sphurana_dev` | Developer | Every screen, always. The only account that can change who sees what. |
| `Sphurana_app` | Application Engineer | Only the screens `Sphurana_dev` has enabled. |

Sign in as `Sphurana_dev` and open **Access Control** from the account menu (top right) to choose which screens `Sphurana_app` can see. The choices are Activity Monitor, Query Log, Script Generator, and Schema Diff. It opens as an overlay rather than a sidebar screen, so it's reachable without connecting to a database first — granting a colleague access shouldn't require picking a Postgres server you don't otherwise need.

Two things worth knowing:

- **It starts closed.** Until a developer grants something, `Sphurana_app` sees no screens at all. That's deliberate — a fresh install shouldn't hand out access nobody chose, and the first of those screens can terminate live backends.
- **Query Log is granted separately from Activity Monitor**, even though they sit in the same tab strip. Watching sessions reads `pg_stat_activity`; starting the query log rewrites instance-wide logging settings and needs superuser. Bundling them would make "let them watch sessions" quietly also mean "let them reconfigure logging for every database on the server".

Access is enforced server-side, per route — hiding a sidebar button stops nobody from calling the API directly, so an ungranted screen's endpoints return `403` regardless of what the browser shows. Revoking a screen takes effect on the engineer's next API call; their sidebar catches up on their next page load.

The configuration lives in `sphurana-access.json` (git-ignored, path overridable via `SPHURANA_ACCESS_CONFIG`). If that file is missing or unreadable, access falls back to *closed*, not open.

## Running

```bash
npm run dev
```

Runs the Vite frontend (`:5173`) and the Express backend (`:4000`) together via `concurrently`, with `[web]`/`[api]` prefixed logs. The backend restarts itself on file changes (`node --watch`).

To run them separately (e.g. so you can debug the backend in an IDE without a competing instance fighting for the port — see the debugging note below):

```bash
npm run dev:web   # frontend only
npm run dev:api   # backend only
```

Open `http://localhost:5173`.

### ⚠️ This binds to your whole network, not just this machine

Sphurana is built to scan and connect to Postgres servers elsewhere on the LAN, so the dev server binds to every network interface (`host: true` in `vite.config.js`), not just `localhost`. That means anyone else on the same network — not just you — can reach the app and its login page at your machine's LAN IP. Run it only on a trusted network, behind a firewall/VPN, not on open or shared networks.

### ⚠️ Debugging the backend

Never run `npm run dev` (or `dev:api`) at the same time as an IDE debug session for the backend — both will try to bind port 4000, and whichever wins silently swallows all your traffic, making breakpoints look "broken" when they're actually just never receiving requests. Use `npm run dev:web` for the frontend and start the backend exclusively through your IDE's debugger (see `.vscode/launch.json`, config "Debug Sphurana API").

## Project structure

```
src/                     React frontend
  components/            Screens and modules (LoginScreen, ConnectScreen, ActivityModule, ...)
                         AccessControlModule/Dialog and UserMenu handle the developer's
                         per-screen grants and the signed-in account indicator
  data/                  Mock data still used by not-yet-wired features
  lib/                   Shared fetch helper (api.js) and Tailwind class constants (ui.js)
server/                  Express backend
  routes/                auth.js, db.js, activity.js, accessControl.js, ...
  roles.js               The two fixed accounts, the screen catalog, credential checking
  screenAccess.js        Which screens Sphurana_app may see; stored as JSON, fails closed
  connectionStore.js     Per-session live pg.Pool objects (can't live in the session store itself)
  requireEnv.js          Startup validation: required env vars present, numeric ones valid
  envNumbers.js          Parses numeric env vars safely (range/integer checked, never NaN)
  loginLockout.js        Brute-force protection: queues login attempts per IP (never refuses valid credentials)
  activeSessions.js      Caps concurrent logged-in sessions per account, evicting the stalest
  connectionPoolWatchdog.js   Periodic cleanup of stale/orphaned session pools
  logStreamTargets.js    Multi-session coordination for query log streaming
  pgIdent.js             Safe SQL identifier quoting and schema.name construction
  validateConnectionParams.js  Rejects malformed connection input before it can reach pg (crash guard)
  pgErrorGuard.js        Attaches 'error' listeners to every pg pool/client (crash guard)
devPorts.js              Dev web/API ports, derived once and shared by Vite and the server
.vscode/launch.json      IDE debug config for the backend
```

`devPorts.js` sits at the repo root rather than under `server/` because [vite.config.js](vite.config.js) imports it too. Vite proxies `/api` to the backend, so the two have to agree on a port; deriving both from one place makes disagreement impossible. Setting `PORT` moves *both* (the API lands 1000 above it), which is how you run a second checkout alongside one already holding 5173/4000.

## Building for production

```bash
npm run build
```

Outputs a static frontend bundle via Vite (`dist/`, git-ignored). The backend (`server/`) still needs to run separately in production — there's no bundling step for it yet, and it doesn't serve the frontend, so something in front has to serve `dist/` and proxy `/api` to it.

## Deploying

Use the installers in [deploy/](deploy/) — they install Sphurana as a service behind its own web server on port 8443, check the machine before changing anything, and verify the result:

```bash
sudo ./deploy/install.sh          # Linux
```

```powershell
.\deploy\install.ps1             # Windows (as Administrator)
```

`deploy/bundle.sh` builds self-contained offline bundles for field engineers (Node.js runtime, web server and prebuilt frontend included, so a customer site needs no internet and nothing preinstalled). [deploy/README.md](deploy/README.md) is the engineer-facing procedure.

See **[DEPLOYMENT.md](DEPLOYMENT.md)** for what the installers do and why, how to deploy by hand, capacity tuning, and the operational hazards to know about — notably that stopping the backend mid-stream leaves query logging switched on across the target Postgres server, and that the installers ship the same two passwords at every site.
