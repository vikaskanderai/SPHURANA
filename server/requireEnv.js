import { envNumberProblems } from "./envNumbers.js";
import { webPort, apiPort } from "../devPorts.js";

// Both account passwords are required, not just one: a deployment that set
// only the developer's would leave the Application Engineer account
// unreachable with no error anywhere, which looks like a bug in login rather
// than a missing line in .env. Usernames aren't here because they aren't
// configurable — see server/roles.js.
export const REQUIRED_ENV_VARS = ["SESSION_SECRET", "SPHURANA_DEV_PASSWORD", "SPHURANA_APP_PASSWORD"];

// Pure — easy to unit test without touching process.exit.
export function getMissingRequiredEnvVars(env) {
  return REQUIRED_ENV_VARS.filter(name => !env[name]);
}

// A misconfigured deployment (no .env, or an incomplete one) used to fall
// back to a hardcoded SESSION_SECRET and leave the account passwords as
// `undefined`, which login then compared against with `!==` — meaning any
// login attempt would simply fail rather than the app visibly refusing to
// start insecurely configured. Failing loudly here means a broken
// deployment is obvious immediately, not discovered as "login mysteriously
// doesn't work" or, worse, running for months on a shared "dev-secret".
export function requireEnvOrExit(env = process.env) {
  const missing = getMissingRequiredEnvVars(env);
  if (missing.length > 0) {
    console.error(
      `Refusing to start: missing required environment variable(s): ${missing.join(", ")}.\n` +
      `Set them in .env before running Sphurana — see .env.example.`
    );
    process.exit(1);
  }

  // The optional numeric settings (caps, ports) are parsed where they're
  // used, which happens at import time — before this runs. They can't throw
  // there without producing a stack trace instead of a message, so they fall
  // back to their defaults and record the problem for reporting here.
  //
  // This refuses to start rather than carrying on with the defaults. Silently
  // ignoring a setting is how "I configured it and nothing changed" becomes
  // an afternoon of debugging: the deployer asked for something specific,
  // and quietly doing something else is worse than not starting.
  // The caps record their problem at import time, so they're already known
  // by now. The ports don't — they're read fresh on every call so Vite and
  // the server can't disagree — so they have to be probed explicitly here,
  // or a bad PORT would slip past this check and surface as a RangeError out
  // of app.listen() instead.
  webPort();
  apiPort();

  const numberProblems = envNumberProblems();
  if (numberProblems.length > 0) {
    console.error(
      `Refusing to start: invalid environment variable value(s).\n` +
      numberProblems.map(p => `  - ${p}`).join("\n") +
      `\nCorrect them in .env before running Sphurana — see .env.example.`
    );
    process.exit(1);
  }
}
