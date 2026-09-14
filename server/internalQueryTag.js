// Marks a query as Sphurana's own housekeeping (polling, connection checks,
// log-stream plumbing) rather than something a human ran against the database.
// A SQL comment survives into pg's log output verbatim, so the query log can
// filter on it — this works regardless of which pooled connection/pid actually
// issues the query, unlike pid-based filtering alone.
export const INTERNAL_QUERY_TAG = "/* sphurana:internal */";

export function tagInternal(sql) {
  return `${INTERNAL_QUERY_TAG} ${sql}`;
}
