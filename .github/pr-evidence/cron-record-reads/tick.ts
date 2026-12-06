// Runs one real cron tick (dispatch, then the health check the cron route
// runs) and prints the buffers each statement read, from pg_stat_statements.
import { Pool } from "pg";
import { dispatch } from "../../../src/dispatch.ts";
import { operationalHealth } from "../../../src/operation-backlog.ts";
import { PostgresStore, database } from "../../../src/postgres.ts";

const host = {
  list: async () => [],
  get: async () => null,
  create: async () => {
    throw new Error("The measurement starts no workers.");
  },
  destroy: async () => {},
};
const stats = new Pool({ connectionString: process.env.DATABASE_URL, max: 1 });
async function tick() {
  await dispatch(host);
  await operationalHealth(new PostgresStore("__operations__"));
}
await tick(); // Warm the cache and plans, so both sides compare steady state.
await stats.query("SELECT pg_stat_statements_reset()");
const started = performance.now();
await tick();
const elapsedMs = Math.round(performance.now() - started);
const rows = (
  await stats.query(`SELECT calls,shared_blks_hit+shared_blks_read AS buffers,
    round(total_exec_time::numeric,2)::float AS ms,left(regexp_replace(query,'\\s+',' ','g'),110) AS query
    FROM pg_stat_statements WHERE query NOT LIKE '%pg_stat_statements%'
    ORDER BY buffers DESC`)
).rows;
const total = rows.reduce((sum, row) => sum + Number(row.buffers), 0);
console.log(
  JSON.stringify(
    {
      buffersPerTick: total,
      elapsedMs,
      top: rows
        .slice(0, 12)
        .map((row) => ({ ...row, buffers: Number(row.buffers) })),
    },
    null,
    2,
  ),
);
await stats.end();
await database().end();
process.exit(0);
