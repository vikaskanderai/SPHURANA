// Reading a number out of the environment, safely.
//
// The obvious `Number(process.env.X) || fallback` is wrong in three separate
// ways, and this codebase had it in five places:
//
//   - `0` is falsy, so an explicit 0 silently becomes the default and the
//     deployer is never told their setting didn't apply;
//   - garbage parses to NaN, which is also falsy for a cap but propagates
//     happily through arithmetic (`NaN + 1000`) and only fails much later,
//     somewhere that can't explain itself;
//   - nothing checks range or integrality, so a negative or fractional
//     value is taken literally — one of which turned an eviction loop into a
//     crash on the first login, and another of which produced a TCP port
//     above 65535 that Node rejected at listen() time.
//
// So: parse once, validate, and report. Never throw and never return an
// invalid value — module bodies that read config are evaluated when they're
// *imported*, which happens before startup validation can print anything, so
// throwing here would produce a stack trace instead of a clear message and
// returning something invalid would resurface later as a cryptic low-level
// error far from the setting that caused it. Invalid input falls back to the
// default and records a problem for requireEnv.js to report at startup.

// Deduplicated by message: the port helpers re-read the environment on every
// call, so the same problem would otherwise be recorded dozens of times.
const problems = new Set();

/**
 * Returns `{ value, problem }`. `problem` is a human-readable string when the
 * configured value was unusable (and `value` is then the fallback), null
 * otherwise. Unset and empty-string are both treated as "not configured",
 * since `FOO=` in a .env file means the deployer left it blank, not zero.
 */
export function boundedInt(raw, { name, min, max, fallback }) {
  if (raw === undefined || raw === null || String(raw).trim() === "") {
    return { value: fallback, problem: null };
  }

  const n = Number(raw);
  const shown = JSON.stringify(String(raw));
  let problem = null;

  if (!Number.isFinite(n)) {
    problem = `${name} must be a number (got ${shown}).`;
  } else if (!Number.isInteger(n)) {
    problem = `${name} must be a whole number, not a fraction (got ${shown}).`;
  } else if (n < min || n > max) {
    problem = `${name} must be between ${min} and ${max} (got ${n}).`;
  }

  if (problem) {
    const full = `${problem} Falling back to ${fallback}.`;
    problems.add(full);
    return { value: fallback, problem: full };
  }
  return { value: n, problem: null };
}

/** Every problem recorded so far, for startup reporting. */
export function envNumberProblems() {
  return [...problems];
}

// Test-only: module-level singleton state, same as the other registries here.
export function _resetForTests() {
  problems.clear();
}
