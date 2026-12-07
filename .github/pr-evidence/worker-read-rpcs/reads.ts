// Makes 150 worker run reads, the check a local or private-connector worker
// makes about once a second while a step runs, and prints the database work
// they caused: statements, write-ahead log (WAL) bytes, and receipt rows.
import { Pool } from "pg";
import { randomUUID } from "node:crypto";
import { PostgresStore, database } from "../../../src/postgres.ts";
import { workerAPI } from "../../../src/worker-api.ts";
import { agentSchema, projectSchema, MODEL } from "../../../src/domain.ts";
import { digest, seal } from "../../../src/secrets.ts";

// Stay under the worker limit of 200 calls per 10 seconds.
const reads = 150;
const stats = new Pool({ connectionString: process.env.DATABASE_URL, max: 1 });
const store = new PostgresStore("clerk:measure_" + randomUUID());
const project = await store.insert(
  "project",
  projectSchema.parse({ origin: "https://example.com", name: "Measure" }),
);
const agent = await store.insert(
  "agent",
  agentSchema.parse({ projectId: project.id, maxActions: 200, maxMinutes: 30 }),
);
const run = await store.insert("run", {
  agentId: agent.id,
  snapshot: { project, agent },
  state: "running",
  phase: "explore",
  model: MODEL,
  actions: 0,
  deadline: Date.now() + 1800000,
  cleanPasses: 0,
  discoveryVersion: 0,
  verifierSessionIds: [],
});
const token = randomUUID();
await stats.query(
  `INSERT INTO lux_jobs(run_id,owner,token_hash,token_box,attempt_id,expires_at,state)
   VALUES($1,$2,$3,$4,$5,now()+interval '1 hour','active')`,
  [run.id, store.owner, digest(token), seal(token, run.id), randomUUID()],
);
const read = async () => {
  const response = await workerAPI(
    new Request("http://lux.local/api/worker/store", {
      method: "POST",
      headers: {
        authorization: "Bearer " + token,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        runId: run.id,
        requestId: randomUUID(),
        method: "get",
        args: ["run", run.id],
      }),
    }),
    "store",
  );
  if (response.status !== 200) throw new Error("read " + response.status);
};
await read(); // Warm plans and connections, so both sides compare steady state.
await stats.query("CHECKPOINT");
await stats.query("SELECT pg_stat_statements_reset()");
const lsn = (await stats.query("SELECT pg_current_wal_lsn() AS l")).rows[0].l;
for (let index = 0; index < reads; index++) await read();
const result = (
  await stats.query(
    `SELECT pg_wal_lsn_diff(pg_current_wal_lsn(),$1)::bigint AS wal,
      (SELECT sum(calls) FROM pg_stat_statements
        WHERE query NOT LIKE '%pg_stat_statements%' AND query NOT LIKE '%pg_current_wal_lsn%') AS statements,
      (SELECT count(*) FROM lux_rpc WHERE run_id=$2) AS receipts`,
    [lsn, run.id],
  )
).rows[0];
console.log(
  JSON.stringify(
    {
      workerReads: reads,
      statementsPerRead: Number(result.statements) / reads,
      receiptRowsLeft: Number(result.receipts),
      walKilobytes: Math.round(Number(result.wal) / 1024),
      walBytesPerRead: Math.round(Number(result.wal) / reads),
    },
    null,
    2,
  ),
);
await stats.end();
await database().end();
