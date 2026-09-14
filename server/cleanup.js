// Emergency recovery: if Sphurana crashes while query-log streaming is active,
// it never gets to restore log_min_duration_statement/log_line_prefix on its
// own. Run this standalone (the app doesn't need to be running) to force a
// reset. It restores Postgres's stock defaults, not necessarily whatever
// custom values a deployment had before Sphurana touched them — the running
// app's own /stop restores the *actual* prior values; this is the fallback
// for when that in-memory record is already gone.
import "dotenv/config";
import readline from "node:readline/promises";
import { stdin, stdout } from "node:process";
import pkg from "pg";

const { Client } = pkg;

const DEFAULT_LOG_MIN_DURATION_STATEMENT = "-1";
const DEFAULT_LOG_LINE_PREFIX = "%m [%p] ";

async function prompt() {
  const rl = readline.createInterface({ input: stdin, output: stdout });
  try {
    const host = (await rl.question("Host [localhost]: ")) || "localhost";
    const port = (await rl.question("Port [5432]: ")) || "5432";
    const database = (await rl.question("Database [postgres]: ")) || "postgres";
    const user = (await rl.question("Username [postgres]: ")) || "postgres";
    const password = await rl.question("Password: ");
    return { host, port: Number(port), database, user, password };
  } finally {
    rl.close();
  }
}

async function main() {
  const config = await prompt();
  const client = new Client(config);
  await client.connect();
  try {
    const { rows: [{ is_superuser }] } = await client.query(
      "SELECT current_setting('is_superuser') = 'on' AS is_superuser"
    );
    if (!is_superuser) {
      console.error("This user is not a superuser — cannot reset ALTER SYSTEM settings.");
      process.exitCode = 1;
      return;
    }

    // ALTER SYSTEM SET doesn't accept bind parameters — these are fixed constants
    // we control, not user input, so inlining them is safe.
    await client.query(`ALTER SYSTEM SET log_min_duration_statement = ${DEFAULT_LOG_MIN_DURATION_STATEMENT}`);
    await client.query(`ALTER SYSTEM SET log_line_prefix = '${DEFAULT_LOG_LINE_PREFIX}'`);
    await client.query("SELECT pg_reload_conf()");

    console.log("Reset log_min_duration_statement and log_line_prefix to Postgres defaults, and reloaded config.");
    console.log("Note: logging_collector was left as-is (turning it off also needs a restart, and there's usually no harm leaving it on).");
  } finally {
    await client.end();
  }
}

main().catch(err => {
  console.error("Cleanup failed:", err.message);
  process.exitCode = 1;
});
