// Repeatable proof: an abandoned runtime transaction stops blocking its account.
// Usage, from the repository root, with a disposable PostgreSQL:
// node .github/pr-evidence/abandoned-transaction-timeout/abandoned-lock.mjs "$PWD" ADMIN_URL receipt.json
import { randomBytes, randomUUID } from "node:crypto";
import { writeFileSync } from "node:fs";
import { createRequire } from "node:module";
const [worktree, adminUrl, output] = process.argv.slice(2);
const { Client, Pool } = createRequire(`${worktree}/package.json`)("pg");
const { migrate } = await import(`${worktree}/scripts/migrate.ts`);
const { provisionRuntimeRole } = await import(
  `${worktree}/src/database-permissions.ts`
);

const suffix = randomUUID().replaceAll("-", "").slice(0, 12);
const dbName = `lux_test_abandoned_${suffix}`;
const admin = new Client({ connectionString: adminUrl });
await admin.connect();
await admin.query(`CREATE DATABASE ${dbName}`);
const dbUrl = new URL(adminUrl);
dbUrl.pathname = `/${dbName}`;
const owner = new Pool({ connectionString: dbUrl.toString(), max: 1 });
await migrate(owner);
const roles = { before: `lux_before_${suffix}`, after: `lux_after_${suffix}` };
const password = randomBytes(24).toString("hex");
const setup = await owner.connect();
for (const role of Object.values(roles))
  await provisionRuntimeRole(setup, { name: role, password });
// The role as provisioned before this change: no saved timeouts.
await setup.query(`ALTER ROLE ${roles.before} RESET ALL`);
setup.release();

const roleUrl = (role) => {
  const url = new URL(dbUrl);
  url.username = role;
  url.password = password;
  return url.toString();
};
const lock = "SELECT pg_advisory_xact_lock(hashtextextended($1,0))";
// A client that sends no startup options, like a connection from a pooler.
const abandoned = {};
for (const [label, role] of Object.entries(roles)) {
  const client = new Client({ connectionString: roleUrl(role) });
  client.on("error", () => {});
  await client.connect();
  await client.query("BEGIN");
  await client.query(lock, [`account-${label}`]);
  abandoned[label] = client; // Never committed: the function was frozen.
}
const waitSeconds = 130;
await new Promise((resolve) => setTimeout(resolve, waitSeconds * 1000));

const result = {};
for (const [label, role] of Object.entries(roles)) {
  const next = new Client({
    connectionString: roleUrl(role),
    statement_timeout: 5000,
  });
  await next.connect();
  const sessions = (
    await admin.query(
      "SELECT count(*)::int AS n FROM pg_stat_activity WHERE usename=$1 AND state='idle in transaction'",
      [role],
    )
  ).rows[0].n;
  const started = Date.now();
  try {
    await next.query("BEGIN");
    await next.query(lock, [`account-${label}`]);
    await next.query("COMMIT");
    result[label] = {
      abandonedSessionsStillOpen: sessions,
      nextWrite: "succeeded",
      waitedMs: Date.now() - started,
    };
  } catch (error) {
    result[label] = {
      abandonedSessionsStillOpen: sessions,
      nextWrite: `failed: ${error.message}`,
      waitedMs: Date.now() - started,
    };
  }
  await next.end();
}
for (const client of Object.values(abandoned))
  await client.end().catch(() => {});
await owner.end();
await admin.query(`DROP DATABASE ${dbName} WITH (FORCE)`);
for (const role of Object.values(roles)) await admin.query(`DROP ROLE ${role}`);
await admin.end();
const receipt = {
  command:
    'node .github/pr-evidence/abandoned-transaction-timeout/abandoned-lock.mjs "$PWD" postgresql://postgres:postgres@127.0.0.1:PORT/lux_test_hosted receipt.json',
  postgres: "17 (local, disposable)",
  scenario:
    "A runtime connection begins a transaction, takes an account lock, and then stops responding. A new connection for the same account tries to take the lock 130 seconds later.",
  waitSeconds,
  result,
};
writeFileSync(output, JSON.stringify(receipt, null, 2));
console.log(JSON.stringify(receipt, null, 2));
