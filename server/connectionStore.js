// Live pg.Pool objects can't be stored in the session store (they're not serializable),
// so they live here in memory, keyed by session id, and are torn down on disconnect/logout.
const store = new Map();

export function getConnections(sessionId) {
  if (!store.has(sessionId)) store.set(sessionId, {});
  return store.get(sessionId);
}

export function getConnection(sessionId, name) {
  return getConnections(sessionId)[name];
}

export function setConnection(sessionId, name, conn) {
  getConnections(sessionId)[name] = conn;
}

export async function closeConnection(sessionId, name) {
  const conns = getConnections(sessionId);
  const conn = conns[name];
  if (conn) {
    await conn.pool.end().catch(() => {});
    delete conns[name];
  }
}

export async function closeAllConnections(sessionId) {
  const conns = getConnections(sessionId);
  await Promise.all(Object.keys(conns).map(name => closeConnection(sessionId, name)));
  store.delete(sessionId);
}
