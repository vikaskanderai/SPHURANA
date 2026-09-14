import { Router } from "express";
import { closeAllConnections } from "../connectionStore.js";
import { getLogStream } from "../logStreamStore.js";
import { stopInternal } from "./logStream.js";

export const authRouter = Router();

authRouter.post("/login", (req, res) => {
  const { username, password } = req.body || {};
  if (!username || !password) {
    return res.status(400).json({ error: "Username and password are required." });
  }
  if (username !== process.env.SPHURANA_USER || password !== process.env.SPHURANA_PASSWORD) {
    return res.status(401).json({ error: "Invalid username or password." });
  }
  req.session.user = username;
  res.json({ ok: true, user: username });
});

authRouter.post("/logout", async (req, res) => {
  const sessionId = req.sessionID;
  const stream = getLogStream(sessionId);
  // Must release the log stream's dedicated client (and restore its settings)
  // before closing the pool — pool.end() waits indefinitely for any checked-out
  // client that's never released.
  if (stream) await stopInternal(sessionId, stream).catch(() => {});
  req.session.destroy(async () => {
    await closeAllConnections(sessionId);
    res.json({ ok: true });
  });
});

authRouter.get("/me", (req, res) => {
  if (req.session.user) {
    res.json({ authenticated: true, user: req.session.user });
  } else {
    res.json({ authenticated: false });
  }
});

export function requireAuth(req, res, next) {
  if (!req.session.user) return res.status(401).json({ error: "Not signed in." });
  next();
}
