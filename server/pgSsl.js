export function sslOptionFor(sslMode) {
  switch (sslMode) {
    case "prefer":
    case "require":
      // Encrypted, but the certificate isn't checked against a CA — correct
      // for "require" (verification is what "verify-full" is for), and the
      // starting point for "prefer" before connectWithSslMode below decides
      // whether to retry without encryption at all.
      return { rejectUnauthorized: false };
    case "verify-full":
      return { rejectUnauthorized: true };
    default:
      return false;
  }
}

// pg's own wording for this specific failure (node_modules/pg/lib/connection.js).
// Matched case-insensitively and as a substring rather than exact equality —
// an exact match breaks silently (falls through to "just a real error,
// don't retry") the moment pg changes punctuation, wraps the message with
// extra context, or a different casing slips in from some other layer, and
// a startup-time check (tests/pgSsl.knownErrorText.test.js) pins the literal
// text so a real wording change in a future pg version is caught loudly
// instead of quietly breaking the "prefer" SSL retry.
const SSL_UNSUPPORTED_RE = /does not support ssl connections/i;

function isSslUnsupportedError(err) {
  return typeof err?.message === "string" && SSL_UNSUPPORTED_RE.test(err.message);
}

// pg has no built-in "try SSL, fall back to plaintext" negotiation — read
// straight from its own source (node_modules/pg/lib/connection.js): the
// instant a server replies 'N' to the SSL request, it ends the stream and
// throws, it does not retry in the clear. This fills that gap for "prefer"
// specifically. `tryConnect(sslOption)` must attempt a connection with the
// given option, validate it, and either return a usable result or throw —
// on any *other* failure (bad password, unreachable host, etc.) this does
// not retry, so a real problem never gets silently masked as "downgraded to
// plaintext and it worked."
export async function connectWithSslMode(sslMode, tryConnect) {
  const candidates = sslMode === "prefer" ? [sslOptionFor(sslMode), false] : [sslOptionFor(sslMode)];
  for (let i = 0; i < candidates.length; i++) {
    try {
      return await tryConnect(candidates[i]);
    } catch (err) {
      const isLastCandidate = i === candidates.length - 1;
      if (isLastCandidate || !isSslUnsupportedError(err)) throw err;
    }
  }
}
