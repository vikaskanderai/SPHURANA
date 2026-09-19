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

`.env` fields (all three are **required** — the app will refuse to start without them):

| Variable | Purpose |
|---|---|
| `SPHURANA_USER` | Username to log into the Sphurana console itself (not a Postgres connection) |
| `SPHURANA_PASSWORD` | Password for the above account |
| `SESSION_SECRET` | A long, random string used to cryptographically sign the session cookie. Should be at least 32 bytes of high-entropy data. **Critical:** change this for each deployment; reusing it across deployments compromises session security. |
| `API_PORT` | Backend port (optional, default 4000) |
| `SPHURANA_MAX_BACKENDS` | Total Postgres backends held open across all sessions at once (optional, default 40). Counted in backends rather than pools, since one pool holds several. Keep it comfortably under the target server's `max_connections` so other clients still fit. |
| `SPHURANA_MAX_SESSIONS` | How many browsers may be logged in simultaneously (optional, default 10). Logging in past this evicts the stalest session rather than refusing the new login. |

`.env` is git-ignored — it's per-machine, never committed.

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
  data/                  Mock data still used by not-yet-wired features
  lib/                   Shared fetch helper (api.js) and Tailwind class constants (ui.js)
server/                  Express backend
  routes/                auth.js, db.js, activity.js, ...
  connectionStore.js     Per-session live pg.Pool objects (can't live in the session store itself)
  requireEnv.js          Startup validation: ensures required env vars (.env) are present
  loginLockout.js        Brute-force protection: queues login attempts per IP (never refuses valid credentials)
  activeSessions.js      Caps concurrent logged-in sessions, evicting the stalest
  connectionPoolWatchdog.js   Periodic cleanup of stale/orphaned session pools
  logStreamTargets.js    Multi-session coordination for query log streaming
  pgIdent.js             Safe SQL identifier quoting and schema.name construction
  validateConnectionParams.js  Rejects malformed connection input before it can reach pg (crash guard)
  pgErrorGuard.js        Attaches 'error' listeners to every pg pool/client (crash guard)
.vscode/launch.json      IDE debug config for the backend
```

## Building for production

```bash
npm run build
```

Outputs a static frontend bundle via Vite. The backend (`server/`) still needs to run separately in production — there's no bundling step for it yet.
