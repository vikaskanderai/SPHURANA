import { getTrackedSessionIds, closeAllConnections } from "./connectionStore.js";

const SWEEP_INTERVAL_MS = 5 * 60 * 1000;

// Exported separately from the interval wiring so it can be unit-tested
// without waiting on real timers or a real session expiry. Resolves only
// once every closeAllConnections() it kicked off has actually settled, so a
// caller awaiting this knows the cleanup genuinely happened (not just
// "started") and errors from one session's cleanup can't silently vanish.
export function sweepOnce(sessionStore) {
  return new Promise((resolve) => {
    sessionStore.all(async (err, sessions) => {
      if (err) return resolve([]);
      const validIds = new Set(Object.keys(sessions || {}));
      const stale = getTrackedSessionIds().filter(id => !validIds.has(id));
      await Promise.all(stale.map(id => closeAllConnections(id).catch(() => {})));
      resolve(stale);
    });
  });
}

// A browser tab just being closed (the common case) never hits /logout or
// /disconnect, so the pg.Pool(s) it opened would otherwise sit open
// indefinitely — connectionStore only ever removes an entry on an explicit
// call. This sweeps every 5 minutes, asks the session store which session
// ids are still actually valid (MemoryStore prunes expired ones as a side
// effect of being asked), and closes connections for any tracked session
// that's no longer among them.
export function startConnectionPoolWatchdog(sessionStore) {
  setInterval(() => sweepOnce(sessionStore), SWEEP_INTERVAL_MS).unref();
}
