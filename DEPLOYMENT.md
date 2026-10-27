# Deploying Sphurana

> **You probably want the installer instead of this document.**
> `deploy/install.sh` (Linux) and `deploy/install.ps1` (Windows) do everything
> below automatically, check the machine first, and verify the result. See
> [deploy/README.md](deploy/README.md) for the field procedure and
> [deploy/bundle.sh](deploy/bundle.sh) for building the offline bundles.
>
> This document is the reference: what the installer actually does, why, and
> how to do it by hand.

For how the app works internally, see [WORKFLOW.md](WORKFLOW.md); for local development, see [README.md](README.md).

Sphurana is an internal ops console with two shared accounts and superuser-level reach into the databases it connects to. Deploy it **on a trusted network, behind a VPN or firewall** — never on a public-facing host.

## What you are deploying

Two pieces, on one machine:

```
     https://sphurana.internal:8443          (Caddy — its own service)
                        │
            ┌───────────┴───────────┐
            │                       │
      /  →  dist/             /api  →  127.0.0.1:4000
      (static bundle)               (node server/index.js)
                                            │
                                            └── outbound to Postgres
                                                on the LAN (:5432…)

     ports 80 / 443                          (left alone — IIS, Apache,
                                              nginx, whatever is there)
```

**Sphurana serves on port 8443, not 443.** Target machines commonly already run
IIS hosting other applications, and those must keep working, so Sphurana takes
its own port and never touches ports 80 or 443, the existing web server, its
configuration, or its firewall rules. The visible cost is a port in the URL.

`npm run build` produces the static bundle; the backend is a long-running Node process. **The backend does not serve the frontend** — there is no static-file middleware in [server/index.js](server/index.js). Something in front has to serve `dist/` and forward `/api` to the backend.

### Five constraints to read before you start

These are properties of the current code, not preferences. Each one is load-bearing for the steps below.

**1. The frontend and the API must share one origin.** [src/lib/api.js](src/lib/api.js) fetches relative paths (`/api/...`) with no configurable base URL, and relies on the default `same-origin` cookie behaviour for the session. Serving the bundle from a different host or port than the API does not work — you would need code changes for a base URL, CORS, and `credentials: "include"`.

**2. The web server must run on the same host as the backend.** [server/index.js:25](server/index.js) sets `trust proxy` to `"loopback"` deliberately: `X-Forwarded-For` is honoured only from a proxy connecting over loopback, so an arbitrary client can't spoof its own IP and dodge the login throttle. The cost is that a proxy on a *different* machine is not trusted either — every client would then look like the proxy's single IP to Express, and the per-IP login queueing in [server/loginLockout.js](server/loginLockout.js) would collapse into one shared queue, where anyone's failed attempts slow down everyone's logins.

**3. Run exactly one backend process.** Sessions ([`MemoryStore`](server/index.js)), live connection pools ([connectionStore.js](server/connectionStore.js)), login throttle state ([loginLockout.js](server/loginLockout.js)), and log-stream coordination ([logStreamTargets.js](server/logStreamTargets.js)) are all in-memory, per-process singletons. No clustering, no PM2 cluster mode, no second replica behind a load balancer — a second process would have its own disjoint view of all four.

**4. Stopping the process does not restore Postgres logging settings.** There are no `SIGTERM`/`SIGINT` handlers anywhere in `server/`. If the backend stops while a Query Log stream is active, the target Postgres keeps `log_min_duration_statement = 0` — logging *every statement on the whole server* — until someone resets it. This applies to a clean `systemctl stop` as much as to a crash. See [Recovering Postgres logging settings](#recovering-postgres-logging-settings) below; budget for it before your first restart, not after.

**5. A `PORT` variable in the environment hijacks the API port.** [devPorts.js](devPorts.js) treats a set `PORT` as "this is a second instance" and derives the API port as `PORT + 1000`, **ignoring `API_PORT` entirely**. So a host or service manager that exports `PORT` silently moves the backend — the web server then proxies to a port nothing is listening on, and every page shows 502. Never set `PORT` in the service environment. The installers check for this and refuse.

## Host prerequisites

- **Node.js 22+** (the repo is developed against v22; `express@5` assumes a modern runtime). The installer bundles a runtime, so nothing need be preinstalled.
- **Caddy** on the same host — a single binary, shipped inside the bundle. It is preferred over nginx here for three reasons: it is one file with no package manager involved (so offline installs work), it sets `X-Forwarded-For` and `X-Forwarded-Proto` without configuration, and it imposes no short proxy read timeout, which matters because failed logins are deliberately queued for up to 30 seconds.
- A **TLS certificate** is optional — Caddy issues its own if you have none. Browsers then warn on first visit.
- Outbound network reach from this host to the Postgres servers you intend to manage
- A dedicated unprivileged system user (`sphurana` below) — the process needs no root privileges
- `pg_dump` on the **system** PATH. Script Generator and Schema Diff shell out to it ([routes/schema.js](server/routes/schema.js), [routes/schemaDiff.js](server/routes/schemaDiff.js)); everything else works without it. On Windows, a service sees only the system PATH, never your own.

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
| `SPHURANA_DEV_PASSWORD` | yes | Password for the fixed `Sphurana_dev` account, which always sees every screen and is the only account that can change who sees what. **The installers set this to a shipped default** — see the note below. |
| `SPHURANA_APP_PASSWORD` | yes | Password for the fixed `Sphurana_app` account, which sees only the screens `Sphurana_dev` has enabled. Must differ from the one above — sharing one collapses the distinction the two accounts exist to make; the installers refuse if they match. |
| `SPHURANA_ACCESS_CONFIG` | no | Path to the screen-access config (default `sphurana-access.json` in the working directory). Point this at persistent storage if the working directory is wiped on deploy, or the granted screens reset to none after every release. |
| `SESSION_SECRET` | yes | Output of the command above. Changing it invalidates every existing session on restart. |
| `API_PORT` | no (4000) | The backend's own port, never exposed off-host. Keep the default unless something else on the machine wants 4000. Ignored entirely if `PORT` is set — see constraint 5. |
| `SPHURANA_MAX_BACKENDS` | no (40) | Total Postgres backends held open across *all* sessions. Set this from your target server's `max_connections` — see [Capacity](#capacity) below. |
| `SPHURANA_MAX_SESSIONS` | no (10) | Concurrent logged-in browsers. Past this, the stalest session is evicted rather than the new login refused. |

The backend refuses to start if any of the three required variables is missing, or if any numeric setting is unusable ([requireEnv.js](server/requireEnv.js)) — a misconfigured deployment fails loudly at boot instead of presenting a login that can never succeed, or quietly ignoring a setting someone deliberately asked for.

### The installers ship fixed passwords

⚠️ `deploy/install.sh` and `deploy/install.ps1` configure the same two passwords at
every site and never prompt for them, so that a field engineer has nothing to
choose, type, or write down:

| Account | Shipped password |
|---|---|
| `Sphurana_dev` | `sphurana@admin007` |
| `Sphurana_app` | `sphurana@987` |

Know what that means: **one leaked bundle is a working credential for every
installation**, and Sphurana has superuser reach into the databases it connects
to and binds to the whole LAN. The values live in the repository and in every
bundle handed out.

Two ways to not use them:

- Put `DEV_PASSWORD` / `APP_PASSWORD` in an answers file (see
  [deploy/answers.example.conf](deploy/answers.example.conf)) for a per-site install.
- Edit `.env` on the machine afterwards and restart the service. A later
  re-install keeps what it finds, so an upgrade never reverts a customer who
  has done this.

Deploying by hand — following this document rather than the installer — put
your own values in `.env` and ignore the shipped ones entirely.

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

Caddy, as its own systemd service. One binary, one config file, and — critically
— it never goes near ports 80 or 443.

`/opt/sphurana/Caddyfile`:

```
{
    admin off
    # Without this, Caddy ALSO binds port 80 to redirect http->https, even
    # though the site below is on 8443 — and that collides with IIS/Apache/
    # nginx. This single line is what makes coexistence work.
    auto_https disable_redirects
    # Caddy would otherwise try to install its own root certificate into the
    # machine trust store on every start. It runs unprivileged so that always
    # fails, logging an ERROR that looks alarming when nothing is wrong — and
    # rewriting a customer's trust store is not ours to do.
    skip_install_trust
    # Pinned, not left to the default: Caddy only honours XDG_DATA_HOME on
    # Linux, so on Windows the certificate store would land in the service
    # account's profile, outside anything the uninstaller knows about.
    storage file_system {
        root /var/lib/sphurana/caddy
    }
}

# Port only, no hostname. Naming an address here bakes it into the config, and
# a machine that gets its address by DHCP then stops serving the moment its
# lease changes: the certificate matches no site and every request fails with
# an opaque "TLS alert internal error", typically days after the engineer left.
# A port-only address matches any Host, and on-demand issuance mints a
# certificate for whatever name or IP a client actually asks for — so the
# deployment survives a lease change, and works via hostname, IP or localhost.
:8443 {
    # Caddy issues its own certificate. Replace the whole block with
    #   tls /etc/sphurana/certs/sphurana.crt /etc/sphurana/certs/sphurana.key
    # if the customer provided one — a supplied certificate is for a fixed
    # name, so that deployment does need a stable address.
    tls internal {
        on_demand
    }

    handle /api/* {
        # 127.0.0.1 is required: the backend only trusts X-Forwarded-For from
        # a proxy on loopback (constraint 2). Caddy sets X-Forwarded-For and
        # X-Forwarded-Proto automatically, and imposes no short read timeout —
        # which matters because failed logins are queued for up to 30s
        # (MAX_QUEUE_WAIT_MS in server/loginLockout.js) and long scans and
        # diffs go through here too.
        reverse_proxy 127.0.0.1:4000
    }

    handle {
        root * /opt/sphurana/dist
        try_files {path} /index.html
        file_server
    }
}
```

`/etc/systemd/system/sphurana-proxy.service`:

```ini
[Unit]
Description=Sphurana web server (Caddy)
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=sphurana
Group=sphurana
WorkingDirectory=/opt/sphurana
ExecStart=/opt/sphurana/caddy run --config /opt/sphurana/Caddyfile --adapter caddyfile
ExecReload=/opt/sphurana/caddy reload --config /opt/sphurana/Caddyfile --adapter caddyfile --force
Restart=on-failure
RestartSec=5
# No CAP_NET_BIND_SERVICE: 8443 is unprivileged. Serving on 443 would need it.
NoNewPrivileges=true
ProtectSystem=full
ProtectHome=true
# Caddy keeps its generated certificate here.
Environment=XDG_DATA_HOME=/var/lib/sphurana
Environment=XDG_CONFIG_HOME=/var/lib/sphurana
ReadWritePaths=/var/lib/sphurana

[Install]
WantedBy=multi-user.target
```

```bash
sudo /opt/sphurana/caddy validate --config /opt/sphurana/Caddyfile --adapter caddyfile
```

The address you are asked for is used for the printed URL and for the
post-install checks — not for matching requests, since the site block above
names no host. The installers still reject anything outside letters, digits,
dots and hyphens: whitespace in a site address does not fail but *splits* the
line into several addresses, with the extras silently taking Caddy's default
port 443, and `caddy validate` calls that valid. The port-only site block makes
that unreachable in practice; the check stays as defence in depth.

```bash
sudo systemctl daemon-reload && sudo systemctl enable --now sphurana-proxy
```

Confirm it took only the port it should — this is the check that proves the
existing web server is safe:

```bash
sudo ss -ltnp | grep caddy
```

One `LISTEN ... :8443` line and nothing else. If you see `:80` or `:443`, the
`auto_https disable_redirects` line is missing.

## 5. Close off the backend port

`app.listen(port)` in [server/index.js](server/index.js) passes no host, so the backend binds `0.0.0.0` — port 4000 is reachable from the whole LAN by default, bypassing TLS and the proxy entirely. There is no config option for this; the firewall is your control unless you change the code.

```bash
sudo ufw allow 8443/tcp
```

```bash
sudo ufw deny 4000/tcp
```

Leave any existing rules for 80 and 443 exactly as they are — they belong to
whatever else is serving on this machine.

## 6. Verify the deployment

The installers run all of this automatically and fail the install if any check
does not pass. Doing it by hand, run these from a *different* machine on the
network, not from the host itself. `-k` because an internally-issued
certificate is the normal outcome.

```bash
curl -sk -o /dev/null -w 'frontend: %{http_code}\n' https://sphurana.internal.example:8443/
```

```bash
curl -sk https://sphurana.internal.example:8443/api/auth/me
```

That must print `{"authenticated":false}` — which proves the frontend and the
API are on one origin (constraint 1).

```bash
curl -sk -c /tmp/sph.jar -X POST https://sphurana.internal.example:8443/api/auth/login -H 'Content-Type: application/json' -d '{"username":"Sphurana_dev","password":"sphurana@admin007"}'
```

Expect `{"ok":true,...}` with `role`, `isDeveloper` and the `screens` array. Use
whatever password the deployment actually has if you changed it.

```bash
curl -sk -b /tmp/sph.jar https://sphurana.internal.example:8443/api/auth/me
```

```bash
nc -z -w2 sphurana.internal.example 4000 && echo "EXPOSED - fix the firewall" || echo "closed"
```

Then confirm the existing web server is still serving, which is the check that
matters most on a machine running IIS or Apache:

```bash
curl -sk -o /dev/null -w 'existing site on 443: %{http_code}\n' https://sphurana.internal.example/
```

Finally, confirm the client IP is actually reaching Express. Nothing else
catches a misconfigured proxy. Send five wrong-password logins from one machine
and time them:

```bash
for i in $(seq 1 5); do /usr/bin/time -f "attempt $i: %es" curl -sk -o /dev/null -X POST https://sphurana.internal.example:8443/api/auth/login -H 'Content-Type: application/json' -d '{"username":"Sphurana_dev","password":"wrong"}'; done
```

The first three return immediately; later ones take progressively longer (1s,
2s, 4s…). Now repeat from a *second* machine: those attempts should again be
immediate. If the second machine is also delayed, `X-Forwarded-For` is not
getting through and every operator shares one throttle queue — recheck
constraint 2 and that the proxy really is on `127.0.0.1`.

Log in through a browser and connect to a real Postgres instance to confirm
outbound reach, then grant `Sphurana_app` its screens in Access Control — it
sees nothing at all until someone does.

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

No database migrations are involved, so rollback is just checking out the previous commit and rebuilding. `.env` is untouched by either direction.

Sphurana's one piece of persistent state is the screen-access config
(`SPHURANA_ACCESS_CONFIG`, default `sphurana-access.json` in the working
directory — the installers put it in `/var/lib/sphurana/access.json`). It
survives rollback safely: unknown screen ids are dropped rather than rejected
([screenAccess.js](server/screenAccess.js)), so a config written by a newer
version still loads on an older one.

### Logs

```bash
journalctl -u sphurana -f           # backend
```

```bash
journalctl -u sphurana-proxy -f     # web server
```

## Hardening worth doing

These are gaps in the current code, listed with the change each needs. None is applied in the repo today.

**Change the shipped passwords.** The installers configure the same two passwords at every site (see [The installers ship fixed passwords](#the-installers-ship-fixed-passwords)). Per-site passwords via an answers file, or edited into `.env` afterwards, remove the "one leaked bundle opens every installation" property entirely. This is the highest-value item on this list.

**Mark the session cookie `Secure` and `SameSite`.** [server/index.js](server/index.js) sets `httpOnly` and `maxAge` but not `secure`, so the session cookie will travel over a plaintext connection if one is ever reachable. Behind the Caddy config above (which forwards `X-Forwarded-Proto` and is trusted over loopback), this is safe to turn on:

```js
cookie: { httpOnly: true, secure: true, sameSite: "lax", maxAge: 1000 * 60 * 60 * 8 },
```

⚠️ With `secure: true`, logins over plain HTTP stop working entirely — make sure HTTPS is in place before shipping it. Note that Sphurana deliberately does not redirect from HTTP (that would mean binding port 80, which belongs to the existing web server), so there is no fallback path.

**Bind the backend to loopback.** Rather than relying on the firewall alone, `app.listen(port, "127.0.0.1")` would make port 4000 unreachable off-host by construction. This is a one-line change to [server/index.js](server/index.js) and a strict improvement given the web server must be same-host anyway.

**Put an auth layer in front for hostile networks.** The login throttle is per-process and per-IP; it is not a distributed rate limit and is not hardened against a multi-IP attacker. On anything less than a fully trusted network, front Sphurana with SSO, mTLS, or a WAF.

## What this setup does not give you

Stated plainly so nobody discovers it during an incident:

- **No high availability.** One process on one host; restarting it logs everyone out. Constraint 3 rules out a second replica without code changes.
- **No durable sessions.** `MemoryStore` is in-process and in-memory. A real session store is the prerequisite for ever running more than one instance.
- **No per-user identity or audit trail.** Two shared accounts, not per-person logins. `Sphurana_dev` can run DDL and read log files on target servers, and with the shipped passwords every site's accounts are identical. Who did what is not recorded anywhere.
- **No HTTPS on the standard port.** Sphurana serves on 8443 so the machine's existing web server keeps 80 and 443. Every address therefore carries a port, and there is no HTTP→HTTPS redirect to catch someone who omits it.
- **Superuser required for query log streaming.** [routes/logStream.js](server/routes/logStream.js) refuses with a 403 for non-superusers, because it uses `ALTER SYSTEM` and `pg_read_binary_file`. Other features work fine with an ordinary role.
- **No backend bundling step.** `server/` runs from source against `node_modules`, so the deployed tree needs its dependencies present. The offline bundle ships them prebuilt, so nothing has to be installed at the customer site.
