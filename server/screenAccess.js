import fs from "node:fs";
import path from "node:path";
import { SCREEN_IDS, isDeveloper } from "./roles.js";

// Which screens the Application Engineer account may see. The developer's
// own access isn't stored at all — see screensForRole() below.
//
// This lives in a JSON file rather than a database because Sphurana has no
// database of its own: it connects to whichever Postgres you point it at,
// and those are the servers being operated ON, not a place to keep the
// console's own configuration. A file next to .env is the same trust
// boundary as the passwords already sitting there.
const CONFIG_PATH = process.env.SPHURANA_ACCESS_CONFIG
  || path.join(process.cwd(), "sphurana-access.json");

// Deny by default. "Only configured screens must be visible" read literally:
// until a developer grants something, the Application Engineer has nothing.
// The alternative — seeding some screens as on — would mean a fresh install
// silently granting access nobody chose, and the first of these screens can
// terminate live backends.
const DEFAULT_APP_SCREENS = [];

let cache = null;

function sanitize(ids) {
  // Anything not in the catalog is dropped rather than rejected: this file
  // is hand-editable and survives upgrades, so a screen that was renamed or
  // removed in a later version must not make the whole config unreadable.
  if (!Array.isArray(ids)) return [...DEFAULT_APP_SCREENS];
  return SCREEN_IDS.filter(id => ids.includes(id));
}

/**
 * Reads the stored config, falling back to the default on anything
 * unreadable — a missing file (first run), malformed JSON (hand-edited into
 * a broken state), or an unexpected shape. A broken config file must not
 * take the app down or, worse, fail open.
 */
export function loadAccessConfig() {
  if (cache) return cache;
  try {
    const raw = fs.readFileSync(CONFIG_PATH, "utf8");
    const parsed = JSON.parse(raw);
    cache = { appScreens: sanitize(parsed?.appScreens) };
  } catch {
    cache = { appScreens: [...DEFAULT_APP_SCREENS] };
  }
  return cache;
}

/**
 * Replaces the Application Engineer's screen list. Written atomically —
 * to a temp file in the same directory, then renamed over the target — so an
 * interrupted write can't leave a half-written file that the next startup
 * would read as "no screens configured".
 */
export function setAppScreens(ids) {
  const appScreens = sanitize(ids);
  const next = { appScreens };
  const tmp = `${CONFIG_PATH}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(next, null, 2)}\n`, "utf8");
  fs.renameSync(tmp, CONFIG_PATH);
  cache = next;
  return appScreens;
}

/**
 * The screens a role may see. The developer always gets all of them, and
 * that is not stored anywhere — there is no configuration that can take a
 * screen away from the developer, which also means no way to save a config
 * that locks the only account able to edit configs out of doing so.
 */
export function screensForRole(role) {
  return isDeveloper(role) ? [...SCREEN_IDS] : [...loadAccessConfig().appScreens];
}

export function roleCanSeeScreen(role, screenId) {
  return screensForRole(role).includes(screenId);
}

// Test-only: the config is cached in memory after first read, and tests need
// to point at a fresh file (or re-read one they just wrote) between cases.
export function _resetForTests() {
  cache = null;
}

export const _configPathForTests = () => CONFIG_PATH;
