import pg from "pg";
import { initConfig } from "../shared/config.js";
import { getPostgresConnectionConfig } from "../shared/database/postgres.js";
import { SECURITY_SCAN_QUEUE } from "../shared/database/queue.js";
import { getErrMsg } from "../shared/utils/error-message.js";

// Deleting is opt-in, because this truncates scan history that cost minutes of CPU
// to produce, against whatever DATABASE_URL the shell happens to carry — production
// included. `--dry-run` keeps working: it is simply the default now.
const confirmed = process.argv.includes("--yes");

async function countRows(client: pg.Client, sql: string, params: unknown[] = []): Promise<number> {
  const { rows } = await client.query<{ count: string }>(sql, params);
  return Number(rows[0]?.count ?? 0);
}

async function main(): Promise<void> {
  await initConfig();

  const connectionString = process.env.DIRECT_URL ?? process.env.DATABASE_URL;
  if (!connectionString) {
    console.error("DIRECT_URL or DATABASE_URL is required.");
    process.exit(1);
  }

  const client = new pg.Client(getPostgresConnectionConfig(connectionString));
  await client.connect();

  try {
    const findings = await countRows(client, "SELECT COUNT(*)::text AS count FROM findings");
    const scans = await countRows(client, "SELECT COUNT(*)::text AS count FROM scans");

    let queueJobs = 0;
    let hasPgboss = true;
    try {
      queueJobs = await countRows(
        client,
        "SELECT COUNT(*)::text AS count FROM pgboss.job WHERE name = $1",
        [SECURITY_SCAN_QUEUE],
      );
    } catch {
      hasPgboss = false;
    }

    // Host and database only, never the credentials: this is the line the operator
    // checks before passing --yes, and the only thing that distinguishes local from production.
    const target = URL.canParse(connectionString) ? new URL(connectionString) : null;

    console.log(`Scan data in ${target ? `${target.host}${target.pathname}` : "(unparseable connection string)"}:`);
    console.log(`  findings: ${findings}`);
    console.log(`  scans: ${scans}`);
    console.log(`  pgboss ${SECURITY_SCAN_QUEUE} jobs: ${hasPgboss ? queueJobs : "(pgboss schema not found)"}`);

    if (!confirmed) {
      console.log("Dry run — no changes made. Re-run with --yes to delete the rows above.");
      return;
    }

    if (findings === 0 && scans === 0 && queueJobs === 0) {
      console.log("Nothing to clean up.");
      return;
    }

    await client.query("BEGIN");
    await client.query("TRUNCATE TABLE findings, scans");

    if (hasPgboss) {
      const deleted = await client.query("DELETE FROM pgboss.job WHERE name = $1", [SECURITY_SCAN_QUEUE]);
      console.log(`Removed ${deleted.rowCount ?? 0} pg-boss job(s).`);
    }

    await client.query("COMMIT");
    console.log("Scan tables cleared.");
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    await client.end();
  }
}

main().catch((err: unknown) => {
  const message = getErrMsg(err);
  console.error(`Cleanup failed: ${message}`);
  process.exit(1);
});
