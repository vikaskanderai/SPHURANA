export const REQUIRED_ENV_VARS = ["SESSION_SECRET", "SPHURANA_USER", "SPHURANA_PASSWORD"];

// Pure — easy to unit test without touching process.exit.
export function getMissingRequiredEnvVars(env) {
  return REQUIRED_ENV_VARS.filter(name => !env[name]);
}

// A misconfigured deployment (no .env, or an incomplete one) used to fall
// back to a hardcoded SESSION_SECRET and leave SPHURANA_USER/PASSWORD as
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
}
