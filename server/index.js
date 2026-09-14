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

const app = express();
app.use(express.json());
app.use(session({
  secret: process.env.SESSION_SECRET || "dev-secret",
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

const port = process.env.API_PORT || 4000;
app.listen(port, () => {
  console.log(`Sphurana backend listening on http://localhost:${port}`);
});
