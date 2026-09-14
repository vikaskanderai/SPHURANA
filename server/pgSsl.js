// pg has no true "prefer" (try SSL, fall back to plaintext) negotiation like libpq does,
// so this treats prefer the same as disable — most internal/office-network Postgres
// instances this tool targets don't have SSL configured at all.
export function sslOptionFor(sslMode) {
  switch (sslMode) {
    case "require":
      return { rejectUnauthorized: false };
    case "verify-full":
      return { rejectUnauthorized: true };
    default:
      return false;
  }
}
