// Postgres's own identifier-quoting rule: wrap in double quotes, doubling any
// embedded double quote. These schema/object names are already gated by a
// prior parameterized SELECT that has to match a real catalog row before any
// of this code runs, so this isn't closing an injection hole — it's making
// sure an object whose name legitimately contains a `"` (rare, but legal in
// Postgres) doesn't produce broken SQL in the generated DROP/CREATE text.
export function quoteIdent(name) {
  return `"${String(name).replace(/"/g, '""')}"`;
}

export function qualifiedName(schema, name) {
  return `${quoteIdent(schema)}.${quoteIdent(name)}`;
}
