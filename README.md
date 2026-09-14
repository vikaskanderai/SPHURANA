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

`.env` fields:

| Variable | Purpose |
|---|---|
| `SPHURANA_USER` / `SPHURANA_PASSWORD` | Login credentials for the Sphurana console itself (not a Postgres connection) |
| `SESSION_SECRET` | Signs the session cookie |
| `API_PORT` | Backend port (default 4000) |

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
.vscode/launch.json      IDE debug config for the backend
```

## Building for production

```bash
npm run build
```

Outputs a static frontend bundle via Vite. The backend (`server/`) still needs to run separately in production — there's no bundling step for it yet.
