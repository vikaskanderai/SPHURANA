// Marks a query as Sphurana's own housekeeping (polling, connection checks,
// log-stream plumbing) rather than something a human ran against the database.
// A SQL comment survives into pg's log output verbatim, so the query log can
// filter on it — this works regardless of which pooled connection/pid actually
// issues the query, unlike pid-based filtering alone.
export const INTERNAL_QUERY_TAG = "/* sphurana:internal */";

export function tagInternal(sql) {
  return `${INTERNAL_QUERY_TAG} ${sql}`;
}

// Set as `application_name` on every pg Pool/Client this app opens. Without
// it, Sphurana's own pooled connections are indistinguishable from a real
// client's session in Activity Monitor — including the pool's *other* idle
// members, which `pid <> pg_backend_pid()` in the activity query can't catch
// since that only excludes whichever single backend happens to be running
// the activity query itself right now. A user terminating what looks like an
// ordinary idle session can end up killing Sphurana's own infrastructure
// connection instead — confusing at best, and (before pgErrorGuard.js) a
// process crash. Filtering this out of the activity list up front means it
// can never be selected to terminate in the first place.
export const SPHURANA_APPLICATION_NAME = "sphurana";
