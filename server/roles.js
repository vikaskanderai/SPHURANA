// Sphurana has exactly two accounts, and their usernames are fixed in code
// rather than configurable. That's deliberate: the whole access model below
// keys off *which* of the two you are, so a deployment that could rename or
// add accounts would be a deployment where "developer" no longer reliably
// means developer. Only the passwords are configuration.
export const DEVELOPER = "Sphurana_dev";
export const APP_ENGINEER = "Sphurana_app";

export const ROLES = {
  [DEVELOPER]: "developer",
  [APP_ENGINEER]: "appEngineer",
};

// Which environment variable holds each account's password. Both are
// required at startup (see requireEnv.js) so a half-configured deployment
// fails loudly instead of leaving one account unreachable.
const PASSWORD_ENV_VAR = {
  [DEVELOPER]: "SPHURANA_DEV_PASSWORD",
  [APP_ENGINEER]: "SPHURANA_APP_PASSWORD",
};

/**
 * Every screen the app can show, and what having it actually grants. The ids
 * are the contract between three places that must agree: the sidebar, the
 * developer's access-control form, and the server-side route gates in
 * index.js. Adding a screen means adding it here first.
 *
 * Query Log is listed separately from Activity Monitor even though they share
 * a tab strip, because they are not equivalent grants: the live session view
 * reads pg_stat_activity, while starting the query log runs ALTER SYSTEM
 * against instance-wide logging settings and requires superuser. Bundling
 * them would mean "let them watch sessions" silently also meant "let them
 * reconfigure logging for every database on the server".
 */
export const SCREENS = [
  {
    id: "activity",
    label: "Activity Monitor",
    description: "Live sessions and wait events, including terminating a backend.",
  },
  {
    id: "querylog",
    label: "Query Log",
    description: "Stream every statement that runs. Changes server-wide logging settings while active, and needs superuser.",
  },
  {
    id: "scriptgen",
    label: "Script Generator",
    description: "Browse the schema and generate DDL for selected objects.",
  },
  {
    id: "diff",
    label: "Schema Diff",
    description: "Compare two databases and generate a migration script.",
  },
];

export const SCREEN_IDS = SCREENS.map(s => s.id);

export function isDeveloper(role) {
  return role === ROLES[DEVELOPER];
}

/**
 * Resolves a username/password pair to a role, or null if it isn't one of the
 * two accounts. Usernames are matched case-insensitively — the account set is
 * fixed, so casing carries no meaning and rejecting "sphurana_dev" for its
 * lowercase 's' would only ever be a papercut. The password is the secret.
 */
export function authenticate(username, password) {
  if (typeof username !== "string" || typeof password !== "string") return null;

  const canonical = [DEVELOPER, APP_ENGINEER].find(
    name => name.toLowerCase() === username.trim().toLowerCase()
  );
  if (!canonical) return null;

  const expected = process.env[PASSWORD_ENV_VAR[canonical]];
  // Guarded rather than assumed: if the variable were somehow empty at this
  // point, `password !== undefined` would let any non-empty guess through.
  if (!expected || password !== expected) return null;

  return { username: canonical, role: ROLES[canonical] };
}
