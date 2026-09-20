// Where the dev web server and the dev API listen.
//
// Shared by vite.config.js and server/index.js rather than written out in
// both, because they have to agree: Vite proxies /api to the API's port, so
// if one moves and the other doesn't, every request 502s. Deriving both from
// the same input makes that impossible.
//
// Defaults are unchanged (5173 / 4000) for a plain `npm run dev`. The
// override exists for running a second instance alongside one that already
// holds the defaults — a tool launcher assigning PORT, or two checkouts side
// by side.
import { boundedInt } from "./server/envNumbers.js";

const WEB_DEFAULT = 5173;
const API_DEFAULT = 4000;
const MAX_PORT = 65535;
const OFFSET = 1000;

const readPort = (raw, name, fallback) => boundedInt(raw, { name, min: 1, max: MAX_PORT, fallback });

/**
 * The configured web port, or null when PORT is unset or unusable. Both
 * callers go through this so an invalid PORT is described exactly once, and
 * always in terms of the default it actually falls back to.
 */
function configuredWebPort() {
  const raw = process.env.PORT;
  if (raw === undefined || raw === null || String(raw).trim() === "") return null;
  const parsed = readPort(raw, "PORT", WEB_DEFAULT);
  return parsed.problem ? null : parsed.value;
}

export function webPort() {
  return configuredWebPort() ?? WEB_DEFAULT;
}

export function apiPort() {
  // An assigned PORT means the default web port was taken, i.e. this is a
  // second instance — so the configured API_PORT is the *other* instance's
  // and taking it would just move the collision. Derive from PORT instead.
  //
  // This check has to come first for a second reason: server/index.js loads
  // .env (which usually sets API_PORT) and vite.config.js doesn't, so
  // consulting API_PORT first made the two sides compute different ports —
  // Vite proxied to one port while the server listened on another, and every
  // request 502'd.
  const web = configuredWebPort();
  if (web !== null) {
    // Offsetting upward runs off the end of the port range for any PORT in
    // the top 1000 of it — PORT=65000 produced 66000, which isn't a port at
    // all and which Node rejects at listen() with a RangeError far from the
    // setting that caused it. Going the other way is equally valid and can't
    // overflow: this branch only triggers above 64535, so the result stays
    // comfortably above 63535.
    const up = web + OFFSET;
    return up <= MAX_PORT ? up : web - OFFSET;
  }
  // PORT unset, or set to something unusable (already recorded as a problem
  // by readPort, and reported at startup by requireEnv.js).
  return readPort(process.env.API_PORT, "API_PORT", API_DEFAULT).value;
}
