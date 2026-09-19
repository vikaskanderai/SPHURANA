import "dotenv/config";
import express from "express";
import session from "express-session";
import { authRouter, requireAuth } from "./routes/auth.js";
import { dbRouter } from "./routes/db.js";
import { activityRouter } from "./routes/activity.js";
import { logStreamRouter } from "./routes/logStream.js";
import { networkScanRouter } from "./routes/networkScan.js";
import { schemaRouter } from "./routes/schema.js";
import { diffRouter } from "./routes/schemaDiff.js";
import { startLogStreamWatchdog } from "./logStreamWatchdog.js";
import { startConnectionPoolWatchdog } from "./connectionPoolWatchdog.js";
import { requireEnvOrExit } from "./requireEnv.js";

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
app.use("/api/db", requireAuth, dbRouter);
app.use("/api/activity", requireAuth, activityRouter);
app.use("/api/logstream", requireAuth, logStreamRouter);
app.use("/api/network/scan", requireAuth, networkScanRouter);
app.use("/api/schema", requireAuth, schemaRouter);
app.use("/api/diff", requireAuth, diffRouter);

startLogStreamWatchdog();
startConnectionPoolWatchdog(sessionStore);

const port = process.env.API_PORT || 4000;
app.listen(port, () => {
  console.log(`Sphurana backend listening on http://localhost:${port}`);
});
