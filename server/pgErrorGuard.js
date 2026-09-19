// pg.Pool/pg.Client are Node EventEmitters. Node's own EventEmitter contract
// means emitting 'error' with zero listeners throws it synchronously and
// uncaught — crashing the whole process, not just whatever request happened
// to be using that connection. Postgres can terminate any backend at any
// time for reasons entirely outside this app's control (a DBA's own
// `pg_terminate_backend`, an idle-session timeout, a resource limit — or, as
// reproduced directly, Sphurana's own Activity Monitor terminating one of
// Sphurana's own pooled connections, which is a completely ordinary user
// action, not misuse). Every pool/client this app creates needs an 'error'
// listener attached before it's used, or a single dropped connection anywhere
// takes down the API for every session.
export function guardPoolErrors(pool, label) {
  pool.on("error", (err) => {
    console.error(`[sphurana] pool error (${label}): ${err.message}`);
  });
  return pool;
}

export function guardClientErrors(client, label) {
  client.on("error", (err) => {
    console.error(`[sphurana] client error (${label}): ${err.message}`);
  });
  return client;
}
