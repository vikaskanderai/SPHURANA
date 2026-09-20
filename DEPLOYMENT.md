# Deploying Sphurana

How to run Sphurana on a real host rather than a developer laptop. For how the app works internally, see [WORKFLOW.md](WORKFLOW.md); for local development, see [README.md](README.md).

Sphurana is an internal ops console with one shared credential and superuser-level reach into the databases it connects to. Deploy it **on a trusted network, behind a VPN or firewall** — never on a public-facing host.

## What you are deploying

Two pieces, on one machine:

```
            https://sphurana.internal          (reverse proxy — nginx/Caddy)
                        │
            ┌───────────┴───────────┐
            │                       │
      /  →  dist/             /api  →  127.0.0.1:4000
      (static bundle)               (node server/index.js)
                                            │
                                            └── outbound to Postgres
                                                on the LAN (:5432…)
```

`npm run build` produces the static bundle; the backend is a long-running Node process. **The backend does not serve the frontend** — there is no static-file middleware in [server/index.js](server/index.js). Something in front has to serve `dist/` and forward `/api` to the backend.

### Four constraints to read before you start

These are properties of the current code, not preferences. Each one is load-bearing for the steps below.

**1. The frontend and the API must share one origin.** [src/lib/api.js](src/lib/api.js) fetches relative paths (`/api/...`) with no configurable base URL, and relies on the default `same-origin` cookie behaviour for the session. Serving the bundle from a different host or port than the API does not work — you would need code changes for a base URL, CORS, and `credentials: "include"`.

**2. The reverse proxy must run on the same host as the backend.** [server/index.js:25](server/index.js) sets `trust proxy` to `"loopback"` deliberately: `X-Forwarded-For` is honoured only from a proxy connecting over loopback, so an arbitrary client can't spoof its own IP and dodge the login throttle. The cost is that a proxy on a *different* machine is not trusted either — every client would then look like the proxy's single IP to Express, and the per-IP login queueing in [server/loginLockout.js](server/loginLockout.js) would collapse into one shared queue, where anyone's failed attempts slow down everyone's logins.

**3. Run exactly one backend process.** Sessions ([`MemoryStore`](server/index.js)), live connection pools ([connectionStore.js](server/connectionStore.js)), login throttle state ([loginLockout.js](server/loginLockout.js)), and log-stream coordination ([logStreamTargets.js](server/logStreamTargets.js)) are all in-memory, per-process singletons. No clustering, no PM2 cluster mode, no second replica behind a load balancer — a second process would have its own disjoint view of all four.

**4. Stopping the process does not restore Postgres logging settings.** There are no `SIGTERM`/`SIGINT` handlers anywhere in `server/`. If the backend stops while a Query Log stream is active, the target Postgres keeps `log_min_duration_statement = 0` — logging *every statement on the whole server* — until someone resets it. This applies to a clean `systemctl stop` as much as to a crash. See [Recovering Postgres logging settings](#recovering-postgres-logging-settings) below; budget for it before your first restart, not after.

## Host prerequisites

- **Node.js 22+** (the repo is developed against v22; `node --watch` and `express@5` both assume a modern runtime)
- **nginx** (or Caddy) on the same host
- A **TLS certificate** for the hostname you'll serve — internal CA or Let's Encrypt, either is fine
- Outbound network reach from this host to the Postgres servers you intend to manage
- A dedicated unprivileged system user (`sphurana` below) — the process needs no root privileges

## 1. Install and build

`dist/` is git-ignored, so build on the host (or ship a build artifact produced by identical Node/npm versions).

```bash
sudo mkdir -p /opt/sphurana
sudo chown sphurana:sphurana /opt/sphurana
sudo -u sphurana git clone <your-remote> /opt/sphurana
cd /opt/sphurana
sudo -u sphurana npm ci
sudo -u sphurana npm run build
```

`npm ci` (not `npm install`) so the deployed tree matches `package-lock.json` exactly. The build writes `dist/index.html` plus hashed assets under `dist/assets/` — around 200 KB of JS, 18 KB of CSS.

Run the test suite before you cut over; it's fast and needs no database:

```bash
npm test
```

## 2. Configure `.env`

```bash
sudo -u sphurana cp /opt/sphurana/.env.example /opt/sphurana/.env
sudo chmod 600 /opt/sphurana/.env
```

Generate a fresh secret — **per deployment**, never reused from another host or from a developer machine:

```bash
openssl rand -base64 48
```

| Variable | Required | Production guidance |
|---|---|---|
| `SPHURANA_DEV_PASSWORD` | yes | Password for the fixed `Sphurana_dev` account, which always sees every screen and is the only account that can change who sees what. Long and random: it is compared in plaintext against the env var and is the only thing between a LAN client and superuser database access. |
| `SPHURANA_APP_PASSWORD` | yes | Password for the fixed `Sphurana_app` account, which sees only the screens `Sphurana_dev` has enabled. Give it a *different* password — sharing one collapses the distinction the two accounts exist to make. |
| `SPHURANA_ACCESS_CONFIG` | no | Path to the screen-access config (default `sphurana-access.json` in the working directory). Point this at persistent storage if the working directory is wiped on deploy, or the granted screens reset to none after every release. |
| `SESSION_SECRET` | yes | Output of the command above. Changing it invalidates every existing session on restart. |
| `API_PORT` | no (4000) | Keep the default unless something else on the host wants 4000; it is never exposed off-host. |
| `SPHURANA_MAX_BACKENDS` | no (40) | Total Postgres backends held open across *all* sessions. Set this from your target server's `max_connections` — see [Capacity](#capacity) below. |
| `SPHURANA_MAX_SESSIONS` | no (10) | Concurrent logged-in browsers. Past this, the stalest session is evicted rather than the new login refused. |

The backend refuses to start if any of the three required variables is missing ([requireEnv.js](server/requireEnv.js)) — a misconfigured deployment fails loudly at boot instead of presenting a login that can never succeed.

⚠️ **`dotenv` reads `.env` from the process's working directory.** The systemd unit below sets `WorkingDirectory=/opt/sphurana` for exactly this reason. If you'd rather keep secrets out of the application directory, drop `.env` and use `EnvironmentFile=` in the unit instead — the app reads `process.env` either way.

## 3. Run the backend under systemd

`/etc/systemd/system/sphurana.service`:

```ini
[Unit]
Description=Sphurana backend (Postgres operations console)
After=network-online.target
Wants=network-online.target
StartLimitIntervalSec=60
StartLimitBurst=5

[Service]
Type=simple
User=sphurana
Group=sphurana
WorkingDirectory=/opt/sphurana
Environment=NODE_ENV=production
ExecStart=/usr/bin/node server/index.js
Restart=on-failure
RestartSec=5
StandardOutput=journal
StandardError=journal

[Install]
WantedBy=multi-user.target
```

```bash
sudo systemctl daemon-reload
sudo systemctl enable --now sphurana
sudo systemctl status sphurana
```

Notes on the unit:

- `ExecStart` runs `node server/index.js` directly — **not** `npm run dev` or `node --watch`, which are development-only and restart the process on file changes.
- `StartLimitBurst=5` matters because a missing env var exits with code 1, which `Restart=on-failure` would otherwise retry forever every 5 seconds. With the limit, systemd gives up and shows the failure.
- You will see `Warning: connect.session() MemoryStore is not designed for a production environment` on startup. That is expected here and not (yet) a bug: `MemoryStore`'s documented failure mode is unbounded growth, and [activeSessions.js](server/activeSessions.js) caps concurrent sessions specifically to remove the "unbounded" part. It becomes a real problem only if Sphurana ever runs multi-process — see constraint 3.

## 4. Serve the frontend and proxy the API

nginx site config:

```nginx
server {
    listen 80;
    server_name sphurana.internal.example;
    return 301 https://$host$request_uri;
}

server {
    listen 443 ssl;
    server_name sphurana.internal.example;

    ssl_certificate     /etc/ssl/certs/sphurana.crt;
    ssl_certificate_key /etc/ssl/private/sphurana.key;

    root /opt/sphurana/dist;
    index index.html;

    location / {
        try_files $uri $uri/ /index.html;
    }

    location /api/ {
        proxy_pass http://127.0.0.1:4000;
        proxy_set_header Host              $host;
        proxy_set_header X-Real-IP         $remote_addr;
        proxy_set_header X-Forwarded-For   $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;

        # Login attempts are deliberately *queued* rather than refused, for up
        # to 30s (MAX_QUEUE_WAIT_MS in server/loginLockout.js). nginx's 60s
        # default is fine; do not tune this below ~60s or throttled-but-valid
        # logins will surface as 504s.
        proxy_read_timeout 120s;
    }
}
```

- `proxy_pass` targets `127.0.0.1` — the loopback hop is what makes `X-Forwarded-For` trusted (constraint 2).
- `X-Forwarded-For` is the header that carries the real client IP through to the per-IP login throttle. Without it, the throttle is effectively global.
- Long-running scans and diffs go through this location too; the generous read timeout covers them as well.

```bash
sudo nginx -t && sudo systemctl reload nginx
```

## 5. Close off the backend port

`app.listen(port)` in [server/index.js:53](server/index.js) passes no host, so the backend binds `0.0.0.0` — port 4000 is reachable from the whole LAN by default, bypassing TLS and the proxy entirely. There is no config option for this; the firewall is your control unless you change the code.

```bash
sudo ufw allow 443/tcp
sudo ufw deny 4000/tcp
sudo ufw enable
```

## 6. Verify the deployment

Run these from a *different* machine on the network, not from the host itself.

```bash
# Frontend is served
curl -sS -o /dev/null -w '%{http_code}\n' https://sphurana.internal.example/          # 200

# API is reachable through the proxy, same origin
curl -sS https://sphurana.internal.example/api/auth/me                                # {"authenticated":false}

# Login works end to end
curl -sS -c /tmp/sph.jar -X POST https://sphurana.internal.example/api/auth/login \
  -H 'Content-Type: application/json' \
  -d '{"username":"YOUR_USER","password":"YOUR_PASSWORD"}'                            # {"ok":true,...}

# Session cookie is accepted
curl -sS -b /tmp/sph.jar https://sphurana.internal.example/api/auth/me                # {"authenticated":true,...}

# Backend port is NOT reachable off-host
nc -z -w2 sphurana.internal.example 4000 && echo "EXPOSED — fix the firewall" || echo "closed"
```

Then confirm the client IP is actually reaching Express — this is the check that catches a misconfigured proxy, and nothing else will. Send four or five wrong-password logins in quick succession from one machine and time them:

```bash
for i in $(seq 1 5); do
  /usr/bin/time -f "attempt $i: %es" curl -sS -o /dev/null -X POST \
    https://sphurana.internal.example/api/auth/login \
    -H 'Content-Type: application/json' -d '{"username":"x","password":"y"}'
done
```

The first three return immediately; later ones take progressively longer (1s, 2s, 4s…). Now repeat from a *second* machine: those attempts should again be immediate. If the second machine is also delayed, `X-Forwarded-For` is not getting through and every operator shares one throttle queue — recheck constraint 2 and the `proxy_set_header` lines.

Finally, log in through a browser and connect to a real Postgres instance to confirm outbound reach and credentials.

## Operating it

### Capacity

Sphurana bounds what it can do to a target database, and the defaults assume a stock `max_connections = 100`. Two knobs, both in `.env`:

| Target `max_connections` | Suggested `SPHURANA_MAX_BACKENDS` |
|---|---|
| 100 (stock) | 40 (default) |
| 50 | 15–20 |
| 500+ | 100+ |

`SPHURANA_MAX_BACKENDS` counts **backends, not pools** — one pool holds several ([connectionStore.js](server/connectionStore.js)). Set it low enough that other clients still fit: the failure this exists to prevent is real and was reproduced — 9 concurrent sessions against a `max_connections=50` server drove it to `FATAL: sorry, too many clients already` and locked an unrelated `psql` out of the database entirely. An ops console that stays up while making the database unusable for everyone else is the worst outcome available.

`SPHURANA_MAX_SESSIONS` (default 10) caps concurrent browsers. Past it, the *stalest* session is evicted — so holding the credential always gets you in, and the bound on `MemoryStore` growth holds.

### Recovering Postgres logging settings

The hazard from constraint 4, and the single most likely production incident with this app: the backend stopped while a Query Log stream was live, so the target server is still logging every statement.

**Symptoms:** a target Postgres writing enormous volumes of log, `log_min_duration_statement` showing `0`, disk filling on the database host.

**Fix** — run from anywhere with network reach and superuser credentials for that server; Sphurana does not need to be running:

```bash
npm run cleanup
```

It prompts for host/port/database/user/password and resets `log_min_duration_statement` and `log_line_prefix` to Postgres's stock defaults, then reloads the config. Note "stock defaults" — not whatever custom values that deployment had before Sphurana touched them. Only a clean `/stop` from the running app restores the *actual* prior values, and that in-memory record dies with the process. `logging_collector` is deliberately left alone.

**Avoiding it:** before any planned restart or upgrade, have operators stop query log streaming from the UI (or log out). The watchdogs help but do not cover a stopped process — [logStreamWatchdog.js](server/logStreamWatchdog.js) auto-stops streams idle for 10 minutes, but only while the backend is alive.

### Restarts

A restart drops all session state (`MemoryStore` is in-process), so **every operator is logged out** and every open connection pool is closed. Nothing is corrupted by this; it is disruptive, not dangerous — with the logging caveat above.

### Upgrades

```bash
cd /opt/sphurana
sudo -u sphurana git fetch && sudo -u sphurana git checkout <tag-or-sha>
sudo -u sphurana npm ci
sudo -u sphurana npm test
sudo -u sphurana npm run build          # dist/ is git-ignored; must be rebuilt every time
sudo systemctl restart sphurana
sudo systemctl status sphurana
```

Then re-run the verification block in step 6. The frontend bundle is content-hashed, so browsers pick up the new build without a cache purge.

### Rollback

```bash
cd /opt/sphurana
sudo -u sphurana git checkout <previous-sha>
sudo -u sphurana npm ci && sudo -u sphurana npm run build
sudo systemctl restart sphurana
```

No database migrations and no persistent application state are involved — Sphurana stores nothing of its own — so rollback is just checking out the previous commit and rebuilding. `.env` is untouched by either direction.

### Logs

```bash
journalctl -u sphurana -f           # backend
tail -f /var/log/nginx/access.log   # proxy
```

## Hardening worth doing

These are gaps in the current code, listed with the change each needs. None is applied in the repo today.

**Mark the session cookie `Secure` and `SameSite`.** [server/index.js:38](server/index.js) sets `httpOnly` and `maxAge` but not `secure`, so the session cookie will travel over a plaintext connection if one is ever reachable. Behind the nginx config above (which forwards `X-Forwarded-Proto` and is trusted over loopback), this is safe to turn on:

```js
cookie: { httpOnly: true, secure: true, sameSite: "lax", maxAge: 1000 * 60 * 60 * 8 },
```

⚠️ With `secure: true`, logins over plain HTTP stop working entirely — make sure HTTPS is in place and the redirect works before shipping it.

**Bind the backend to loopback.** Rather than relying on the firewall alone, `app.listen(port, "127.0.0.1")` would make port 4000 unreachable off-host by construction. This is a one-line change to [server/index.js:53](server/index.js) and a strict improvement given the proxy must be same-host anyway.

**Put an auth layer in front for hostile networks.** The login throttle is per-process and per-IP; it is not a distributed rate limit and is not hardened against a multi-IP attacker. On anything less than a fully trusted network, front Sphurana with SSO, mTLS, or a WAF.

## What this setup does not give you

Stated plainly so nobody discovers it during an incident:

- **No high availability.** One process on one host; restarting it logs everyone out. Constraint 3 rules out a second replica without code changes.
- **No durable sessions.** `MemoryStore` is in-process and in-memory. A real session store is the prerequisite for ever running more than one instance.
- **No per-user identity or audit trail.** One shared credential, and the console can run DDL and read log files on target servers. Who did what is not recorded anywhere.
- **Superuser required for query log streaming.** [routes/logStream.js](server/routes/logStream.js) refuses with a 403 for non-superusers, because it uses `ALTER SYSTEM` and `pg_read_binary_file`. Other features work fine with an ordinary role.
- **No backend bundling step.** `server/` runs from source against `node_modules`, so the deployed tree needs its dependencies installed on the host.
