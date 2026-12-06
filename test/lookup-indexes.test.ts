// Failures: session, worker and command lookups scan every row ever written
// because those tables are keyed by another column and never shrink; the cron
// and worker heartbeat then slow with total history instead of live work, and
// eventually hit the statement timeout. An index that the planner cannot match
// to the real predicate (for example a partial index on the wrong state) looks
// present but still leaves the scan.
import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { performanceDatabase } from "./performance-database.ts";

const owners = 200;
const runsPerOwner = 50;

// The statements below are the shapes the cron, dispatcher, worker heartbeat
// and account pages run. Each must reach its rows through an index.
const lookups = [
  {
    table: "lux_sessions",
    name: "open session for a run",
    sql: "SELECT 1 FROM lux_sessions WHERE owner=$1 AND run_id=$2 AND NOT closed LIMIT 1",
    values: (owner: string, run: string) => [owner, run],
  },
  {
    table: "lux_sessions",
    name: "open session for an account",
    sql: "SELECT 1 FROM lux_sessions WHERE owner=$1 AND NOT closed LIMIT 1",
    values: (owner: string) => [owner],
  },
  {
    table: "lux_jobs",
    name: "unretired worker for an account",
    sql: "SELECT 1 FROM lux_jobs WHERE owner=$1 AND state<>'retired' LIMIT 1",
    values: (owner: string) => [owner],
  },
  {
    table: "lux_jobs",
    name: "running workers for an account",
    sql: "SELECT count(*) FROM lux_jobs WHERE owner=$1 AND state IN ('launching','active','retiring')",
    values: (owner: string) => [owner],
  },
  {
    table: "lux_jobs",
    name: "live workers for an account",
    sql: "SELECT count(*) FROM lux_jobs WHERE owner=$1 AND state NOT IN ('retired','blocked')",
    values: (owner: string) => [owner],
  },
  {
    table: "lux_commands",
    name: "next pending command for a run",
    sql: "SELECT id FROM lux_commands WHERE run_id=$1 AND state='pending' ORDER BY created_at LIMIT 1",
    values: (_owner: string, run: string) => [run],
  },
  {
    table: "lux_commands",
    name: "pending messages for a run",
    sql: "SELECT id FROM lux_commands WHERE owner=$1 AND run_id=$2 AND command='message' AND state='pending'",
    values: (owner: string, run: string) => [owner, run],
  },
];

type Plan = { "Node Type": string; "Relation Name"?: string; Plans?: Plan[] };
const scanned = (plan: Plan, table: string): boolean =>
  (plan["Node Type"] === "Seq Scan" && plan["Relation Name"] === table) ||
  (plan.Plans || []).some((child) => scanned(child, table));

test(
  "session, worker and command lookups use indexes as history grows",
  { timeout: 60000 },
  async () => {
    const db = await performanceDatabase();
    try {
      // Every run has a closed session, a retired worker and a finished
      // command: the history these tables keep forever.
      await db.pool.query(
        `INSERT INTO lux_sessions(session_id,run_id,owner,closed)
         SELECT 's'||o||'-'||r, md5('run'||o||'-'||r)::uuid, 'owner-'||o, true
         FROM generate_series(1,$1) o, generate_series(1,$2) r`,
        [owners, runsPerOwner],
      );
      await db.pool.query(
        `INSERT INTO lux_jobs(run_id,owner,token_hash,token_box,state,attempt_id,expires_at)
         SELECT md5('run'||o||'-'||r)::uuid, 'owner-'||o, 'h', 'b', 'retired', gen_random_uuid(), now()
         FROM generate_series(1,$1) o, generate_series(1,$2) r`,
        [owners, runsPerOwner],
      );
      await db.pool.query(
        `INSERT INTO lux_commands(id,owner,run_id,command,message,state)
         SELECT gen_random_uuid(), 'owner-'||o, md5('run'||o||'-'||r)::uuid, 'message', 'hello', 'done'
         FROM generate_series(1,$1) o, generate_series(1,$2) r`,
        [owners, runsPerOwner],
      );
      // One account has live work, as during a real run.
      const owner = "owner-1";
      const run = randomUUID();
      await db.pool.query(
        "INSERT INTO lux_sessions(session_id,run_id,owner) VALUES($1,$2,$3)",
        [randomUUID(), run, owner],
      );
      await db.pool.query(
        "INSERT INTO lux_jobs(run_id,owner,token_hash,token_box,state,attempt_id,expires_at) VALUES($1,$2,'h','b','active',gen_random_uuid(),now()+interval '1 hour')",
        [run, owner],
      );
      await db.pool.query(
        "INSERT INTO lux_commands(id,owner,run_id,command,message) VALUES($1,$2,$3,'message','next')",
        [randomUUID(), owner, run],
      );
      await db.pool.query("ANALYZE lux_sessions, lux_jobs, lux_commands");

      const results = [];
      for (const lookup of lookups) {
        const values = lookup.values(owner, run);
        const plan = (
          await db.pool.query(
            `EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${lookup.sql}`,
            values,
          )
        ).rows[0]["QUERY PLAN"][0];
        const result = (await db.pool.query(lookup.sql, values)).rows;
        results.push({
          ...lookup,
          values,
          rows: result.length,
          sequentialScan: scanned(plan.Plan, lookup.table),
          executionMs: plan["Execution Time"],
          plan: plan.Plan,
        });
      }
      await mkdir("test-results/lookup-indexes", { recursive: true });
      await writeFile(
        "test-results/lookup-indexes/receipt.json",
        JSON.stringify(
          {
            passed: results.every((result) => !result.sequentialScan),
            historyRowsPerTable: owners * runsPerOwner,
            lookups: results,
          },
          null,
          2,
        ),
      );
      for (const result of results) {
        assert.equal(result.rows, 1, `${result.name} finds the live row`);
        assert.equal(
          result.sequentialScan,
          false,
          `${result.name} must not scan ${result.table}`,
        );
      }
    } finally {
      await db.close();
    }
  },
);
