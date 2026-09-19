import { Router } from "express";
import { closeAllConnections } from "../connectionStore.js";
import { getLogStream } from "../logStreamStore.js";
import { stopInternal } from "./logStream.js";
import { reserveAttemptSlot, recordFailure, recordSuccess } from "../loginLockout.js";
import { registerSession, unregisterSession } from "../activeSessions.js";

export const authRouter = Router();

const wait = (ms) => new Promise(resolve => setTimeout(resolve, ms));

/**
 * Tears a session down completely: its log stream (which holds a checked-out
 * client — pool.end() would hang forever waiting on it, so this must go
 * first), then its database connections, then the stored session itself so
 * its cookie stops working. Used for sessions evicted by the concurrent-
 * session cap; /logout does the same work inline for the session making the
 * request.
 */
async function releaseSession(sessionId, sessionStore) {
  const stream = getLogStream(sessionId);
  if (stream) await stopInternal(sessionId, stream).catch(() => {});
  await closeAllConnections(sessionId).catch(() => {});
  unregisterSession(sessionId);
  await new Promise(resolve => sessionStore.destroy(sessionId, () => resolve()));
}

authRouter.post("/login", async (req, res) => {
  // Checked before claiming a throttle slot: a malformed request carries no
  // guess to rate-limit, and shouldn't be able to push the queue out for a
  // real attempt behind it.
  const { username, password } = req.body || {};
  if (!username || !password) {
    return res.status(400).json({ error: "Username and password are required." });
  }

  // Brute-force protection waits this attempt out rather than rejecting it,
  // so correct credentials are never turned away because of someone else's
  // failed attempts from the same IP — see server/loginLockout.js.
  const { accepted, waitMs, retryAfterMs } = reserveAttemptSlot(req);
  if (!accepted) {
    return res.status(429).json({ error: `Too many attempts in progress. Try again in ${Math.ceil(retryAfterMs / 1000)}s.` });
  }
  if (waitMs > 0) await wait(waitMs);

  if (username !== process.env.SPHURANA_USER || password !== process.env.SPHURANA_PASSWORD) {
    recordFailure(req);
    return res.status(401).json({ error: "Invalid username or password." });
  }
  recordSuccess(req);
  req.session.user = username;

  // One shared credential with no session limit is what turns a per-session
  // connection cap into no cap at all — see server/activeSessions.js. Evicts
  // the stalest session rather than refusing this login, so holding the
  // credential always gets you in.
  for (const evictedId of registerSession(req.sessionID)) {
    await releaseSession(evictedId, req.sessionStore).catch(() => {});
  }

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
    unregisterSession(sessionId);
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
