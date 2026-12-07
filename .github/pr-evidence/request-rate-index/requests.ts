// Counts API requests the way every hosted request does: 2,000 accounts each
// send one read and one write in each of three minutes, so each minute adds a
// new counter row per account and bucket. Prints the write-ahead log (WAL)
// bytes those requests wrote, the counter table's index sizes, and the plan
// for the old-window cleanup that runs on an account's first request.
import { Pool } from "pg";
import { enforceRequestRate } from "../../../src/request-rates.ts";

const accounts = 2000;
const minutes = 3;
const pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 4 });
const lsn = async () =>
  (await pool.query("SELECT pg_current_wal_lsn() AS lsn")).rows[0].lsn;
// Start right after a checkpoint, so both runs pay the same full-page writes.
await pool.query("CHECKPOINT");
const start = await lsn();
const base = Date.UTC(2026, 11, 7, 3, 0, 0);
for (let minute = 0; minute < minutes; minute++)
  for (let index = 0; index < accounts; index++)
    for (const method of ["GET", "POST"])
      await enforceRequestRate(
        pool,
        `clerk:measure_${index}`,
        method,
        new Date(base + minute * 60000 + 1000),
      );
const end = await lsn();
const wal = (
  await pool.query("SELECT pg_wal_lsn_diff($2,$1)::bigint AS bytes", [
    start,
    end,
  ])
).rows[0].bytes;
await pool.query("ANALYZE lux_request_rates");
const indexes = (
  await pool.query(
    `SELECT indexrelid::regclass::text AS name, pg_relation_size(indexrelid)::int AS bytes
     FROM pg_index WHERE indrelid='lux_request_rates'::regclass ORDER BY 1`,
  )
).rows;
const plan = (
  await pool.query(
    "EXPLAIN (COSTS OFF) DELETE FROM lux_request_rates WHERE owner=$1 AND window_start < $2",
    ["clerk:measure_7", new Date(base)],
  )
).rows.map((row) => row["QUERY PLAN"]);
console.log(
  JSON.stringify(
    {
      workload: { accounts, minutes, requests: accounts * minutes * 2 },
      walBytes: Number(wal),
      walBytesPerNewCounter: Math.round(Number(wal) / (accounts * minutes * 2)),
      indexes,
      cleanupPlan: plan,
    },
    null,
    2,
  ),
);
await pool.end();
