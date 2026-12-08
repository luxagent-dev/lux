import { personOwner } from "../src/identity.ts";
import { database, PostgresStore } from "../src/postgres.ts";
import { changeAllowance, accountLimits } from "../src/account-allowances.ts";
import { requireCurrentSchema } from "../src/schema.ts";

// Operator-only CLI: requires an authenticated database connection, never a customer token.
// Example: node --env-file=.env scripts/account-allowance.ts user_ID 3000 2 "Owner allowance" --apply
const [userId, minutes, concurrent, reason, apply] = process.argv.slice(2);
if (
  process.argv.length < 6 ||
  process.argv.length > 7 ||
  !userId ||
  !/^user_[A-Za-z0-9_-]+$/.test(userId) ||
  !minutes ||
  !concurrent ||
  !reason ||
  (apply && apply !== "--apply")
)
  throw new Error(
    "Usage: account-allowance.ts user_ID monthlyMinutes concurrentRuns reason [--apply]. --apply also sets the user limits.",
  );
const pool = database();
try {
  const store = new PostgresStore(personOwner(userId), pool);
  await requireCurrentSchema(store);
  const {
    rows: [identity],
  } = await pool.query("SELECT session_user AS actor");
  const previous = await accountLimits(store);
  const next = await changeAllowance(store, `database:${identity!.actor}`, {
    monthlyMinutes: Number(minutes),
    concurrentRuns: Number(concurrent),
    reason,
    applyToUserLimits: apply === "--apply",
  });
  console.log(JSON.stringify({ owner: store.owner, previous, next }));
} finally {
  await pool.end();
}
