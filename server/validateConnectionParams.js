// pg's wire-protocol startup message serializer (pg-protocol/dist/serializer.js)
// iterates every connection option and calls Buffer.byteLength(value) on it
// with no type check. If `value` isn't a string — an array or object sent as
// `user`/`database` in a JSON body, say — Buffer.byteLength throws
// TypeError [ERR_INVALID_ARG_TYPE] synchronously inside a socket 'connect'
// callback, deep inside pg, outside any try/catch this codebase has. That's
// an uncaught exception: it crashes the whole Node process, not just the
// request — one bad request downs the API for every session. This must run
// BEFORE any value from a request body reaches `new Client(...)` / `new
// Pool(...)`, on every route that builds a connection config from user input.
export class InvalidConnectionParamsError extends Error {}

function isNonEmptyString(v) {
  return typeof v === "string" && v.length > 0;
}

/**
 * Throws InvalidConnectionParamsError if any of host/database/user isn't a
 * non-empty string, or password is present but isn't a string. Port is
 * deliberately not validated here — `Number(port) || 5432` already reduces
 * any type (including arrays/objects) to a safe numeric fallback and never
 * reaches pg with a non-number, so there's nothing to guard.
 */
export function assertValidConnectionParams(body) {
  const { host, database, user, password } = body || {};
  if (!isNonEmptyString(host)) throw new InvalidConnectionParamsError("host must be a non-empty string.");
  assertValidDatabaseName(database);
  if (!isNonEmptyString(user)) throw new InvalidConnectionParamsError("user must be a non-empty string.");
  if (password !== undefined && password !== null && typeof password !== "string") {
    throw new InvalidConnectionParamsError("password must be a string.");
  }
}

/**
 * The same guard for a database name arriving on its own rather than inside a
 * full connection body — `?db=` on a query string, or `{ db }` in a JSON body.
 *
 * Worth its own export because those paths are easy to overlook: a query
 * string doesn't look like connection input, but Express turns a repeated key
 * (`?db=x&db=y`) into an ARRAY without anyone asking, and a JSON body can
 * carry any shape at all. Either one reaches `new Pool({ database })` just as
 * directly as a full connection form does, and crashes the process in exactly
 * the same uncatchable way.
 */
export function assertValidDatabaseName(database) {
  if (!isNonEmptyString(database)) {
    throw new InvalidConnectionParamsError("database must be a non-empty string.");
  }
}
