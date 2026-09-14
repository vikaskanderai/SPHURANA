import { allLogStreams } from "./logStreamStore.js";
import { stopInternal } from "./routes/logStream.js";

const IDLE_LIMIT_MS = 10 * 60 * 1000;
const SWEEP_INTERVAL_MS = 30 * 1000;

// A forgotten browser tab left on the Query Log panel would otherwise leave
// log_min_duration_statement=0 (logging every statement on the whole server)
// on indefinitely. This sweeps every 30s and auto-stops (restoring settings)
// any stream whose last /poll was more than 10 minutes ago.
export function startLogStreamWatchdog() {
  setInterval(() => {
    for (const [sessionId, stream] of allLogStreams()) {
      if (Date.now() - stream.lastPollAt > IDLE_LIMIT_MS) {
        stopInternal(sessionId, stream).catch(() => {});
      }
    }
  }, SWEEP_INTERVAL_MS).unref();
}
