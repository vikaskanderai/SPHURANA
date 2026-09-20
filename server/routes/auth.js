import { Router } from "express";
import { closeAllConnections } from "../connectionStore.js";
import { getLogStream } from "../logStreamStore.js";
import { stopInternal } from "./logStream.js";
import { reserveAttemptSlot, recordFailure, recordSuccess } from "../loginLockout.js";
import { registerSession, unregisterSession } from "../activeSessions.js";
import { authenticate, isDeveloper } from "../roles.js";
import { screensForRole } from "../screenAccess.js";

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

  // Resolves to one of the two fixed accounts, or null. The same generic
  // error covers an unknown username and a wrong password, so this doesn't
  // confirm which of the two accounts exists.
  const account = authenticate(username, password);
  if (!account) {
    recordFailure(req);
    return res.status(401).json({ error: "Invalid username or password." });
  }
  recordSuccess(req);
  req.session.user = account.username;
  req.session.role = account.role;

  // No session limit is what turns a per-session connection cap into no cap
  // at all — see server/activeSessions.js. Evicts the stalest session of
  // THIS account rather than refusing this login, so signing in always
  // works and never disturbs the other account's sessions.
  for (const evictedId of registerSession(req.sessionID, req.session.role)) {
    await releaseSession(evictedId, req.sessionStore).catch(() => {});
  }

  res.json({ ok: true, ...identity(req.session) });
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

/**
 * What the browser is told about who it is. `screens` is resolved fresh on
 * every call rather than captured at login, so a developer revoking a screen
 * takes effect for the Application Engineer on their next page load without
 * needing them to sign out and back in. (Their API calls are blocked
 * immediately either way — the sidebar is a convenience, requireScreen in
 * index.js is the actual boundary.)
 */
function identity(session) {
  return {
    user: session.user,
    role: session.role,
    isDeveloper: isDeveloper(session.role),
    screens: screensForRole(session.role),
  };
}

authRouter.get("/me", (req, res) => {
  if (req.session.user) {
    res.json({ authenticated: true, ...identity(req.session) });
  } else {
    res.json({ authenticated: false });
  }
});

export function requireAuth(req, res, next) {
  if (!req.session.user) return res.status(401).json({ error: "Not signed in." });
  next();
}

/**
 * Route-level enforcement of the screen config. This is the real boundary,
 * not the sidebar: hiding a nav button stops nobody from calling the API
 * directly, so every feature route is gated on the screen it belongs to.
 */
export function requireScreen(screenId) {
  return (req, res, next) => {
    if (!req.session.user) return res.status(401).json({ error: "Not signed in." });
    if (!screensForRole(req.session.role).includes(screenId)) {
      return res.status(403).json({ error: "Your account doesn't have access to this screen." });
    }
    next();
  };
}

/**
 * Requires the account to have been granted at least one screen.
 *
 * For the shared prerequisites of every screen — connecting to a database,
 * and the network scan that finds one to connect to. Those can't be gated on
 * a *specific* screen (they're needed whichever screen you were granted),
 * but "no specific screen" was previously read as "no gate at all", which
 * left an Application Engineer granted nothing at all still able to sweep
 * the LAN for Postgres servers and enumerate every database on whatever it
 * connected to. The UI told that account it had no access; the API disagreed.
 *
 * An account with zero screens has nothing to prepare *for*, so the
 * prerequisite is meaningless to it and is refused outright.
 */
export function requireAnyScreen(req, res, next) {
  if (!req.session.user) return res.status(401).json({ error: "Not signed in." });
  if (screensForRole(req.session.role).length === 0) {
    return res.status(403).json({ error: "Your account hasn't been granted access to any screens." });
  }
  next();
}

export function requireDeveloper(req, res, next) {
  if (!req.session.user) return res.status(401).json({ error: "Not signed in." });
  if (!isDeveloper(req.session.role)) {
    return res.status(403).json({ error: "Only the developer account can do this." });
  }
  next();
}
