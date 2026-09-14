// One dedicated pg client per session for the lifetime of a log stream (not the
// shared pool) — a Pool can spread queries across several physical backends, and
// echo-prevention needs one fixed, known backend pid to filter out.
const store = new Map();

export function getLogStream(sessionId) {
  return store.get(sessionId) ?? null;
}

export function setLogStream(sessionId, state) {
  store.set(sessionId, state);
}

export function clearLogStream(sessionId) {
  store.delete(sessionId);
}

export function allLogStreams() {
  return store.entries();
}
