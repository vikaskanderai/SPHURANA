import "dotenv/config";
import express from "express";
import session from "express-session";
import { authRouter, requireAnyScreen, requireScreen, requireDeveloper } from "./routes/auth.js";
import { accessControlRouter } from "./routes/accessControl.js";
import { dbRouter } from "./routes/db.js";
import { activityRouter } from "./routes/activity.js";
import { logStreamRouter } from "./routes/logStream.js";
import { networkScanRouter } from "./routes/networkScan.js";
import { schemaRouter } from "./routes/schema.js";
import { diffRouter } from "./routes/schemaDiff.js";
import { startLogStreamWatchdog } from "./logStreamWatchdog.js";
import { startConnectionPoolWatchdog } from "./connectionPoolWatchdog.js";
import { requireEnvOrExit } from "./requireEnv.js";
import { apiPort } from "../devPorts.js";

requireEnvOrExit();

const app = express();

// Only trust X-Forwarded-For from a proxy connecting via loopback — i.e.
// Vite's dev proxy (server/index.js runs behind it under `npm run dev`,
// always connecting to localhost:4000 from the same machine), never from an
// arbitrary client. A blanket `trust proxy: true` would let anyone hitting
// this port directly spoof their own X-Forwarded-For and dodge the login
// lockout entirely — the opposite failure from the one this fixes.
app.set("trust proxy", "loopback");

app.use(express.json());

// Held onto explicitly (rather than letting express-session create its own
// internal default) so the connection-pool watchdog can ask it which
// sessions are still valid.
const sessionStore = new session.MemoryStore();
app.use(session({
  store: sessionStore,
  secret: process.env.SESSION_SECRET,
  resave: false,
  saveUninitialized: false,
  cookie: { httpOnly: true, maxAge: 1000 * 60 * 60 * 8 },
}));

app.use("/api/auth", authRouter);

// Connecting to a database — and scanning the network to find one — is a
// prerequisite for every screen, so neither can be gated on a *specific*
// screen without breaking whichever other screen an account was granted.
// They're still gated: requireAnyScreen refuses an account granted nothing
// at all, which would otherwise be able to sweep the LAN and enumerate every
// database on whatever it connected to despite the UI telling it (and the
// developer configuring it) that it had no access to anything.
app.use("/api/db", requireAnyScreen, dbRouter);
app.use("/api/network/scan", requireAnyScreen, networkScanRouter);

// Feature routes are gated on the screen they belong to. This is where
// access is actually enforced: the sidebar only decides what's easy to
// click, and an Application Engineer can call any of these directly.
app.use("/api/activity", requireScreen("activity"), activityRouter);
app.use("/api/logstream", requireScreen("querylog"), logStreamRouter);
app.use("/api/schema", requireScreen("scriptgen"), schemaRouter);
app.use("/api/diff", requireScreen("diff"), diffRouter);

// Who may see what is itself developer-only, both to read and to change.
app.use("/api/access", requireDeveloper, accessControlRouter);

startLogStreamWatchdog();
startConnectionPoolWatchdog(sessionStore);

// Shared with vite.config.js's proxy target so the two can't disagree.
const port = apiPort();
app.listen(port, () => {
  console.log(`Sphurana backend listening on http://localhost:${port}`);
});
