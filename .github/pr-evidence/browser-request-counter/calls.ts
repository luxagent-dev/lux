// Makes 500 hosted browser calls for one run, the way a browser session does,
// and prints what they wrote: new run record versions, write-ahead log (WAL)
// bytes, and how often the account's dashboard change marker moved.
import { Pool } from "pg";
import { randomUUID } from "node:crypto";
import { PostgresStore, database } from "../../../src/postgres.ts";
import { workerAPI } from "../../../src/worker-api.ts";
import { nativeBrowserToken } from "../../../src/native-browser-access.ts";
import { agentSchema, projectSchema, MODEL } from "../../../src/domain.ts";

const calls = 500;
const stats = new Pool({ connectionString: process.env.DATABASE_URL, max: 1 });
const store = new PostgresStore("clerk:measure_" + randomUUID());
const project = await store.insert(
  "project",
  projectSchema.parse({ origin: "https://example.com", name: "Measure" }),
);
// A saved brief of about 4,000 characters. Varied words keep PostgreSQL from
// compressing it far below a real brief.
const words =
  "account billing cart checkout coupon email error form invoice login order page password payment profile refund report search settings shipping signup total update user".split(
    " ",
  );
let seed = 7;
const brief = Array.from({ length: 600 }, () => {
  seed = (seed * 1103515245 + 12345) % 2147483648;
  return words[seed % words.length];
}).join(" ");
const agent = await store.insert(
  "agent",
  agentSchema.parse({
    projectId: project.id,
    task: brief,
    maxActions: 200,
    maxMinutes: 30,
  }),
);
const run = await store.insert("run", {
  agentId: agent.id,
  snapshot: { project, agent },
  state: "running",
  phase: "explore",
  execution: "openai_hosted",
  model: MODEL,
  actions: 0,
  deadline: Date.now() + 1800000,
  cleanPasses: 0,
  discoveryVersion: 0,
  verifierSessionIds: [],
  sessionAttempt: randomUUID(),
  sessionId: "session-measure",
  nativeBrowserStartedAt: new Date().toISOString(),
});
const token = nativeBrowserToken(store.owner, run);
const snapshot = async () =>
  (
    await stats.query(
      `SELECT pg_current_wal_lsn() AS lsn,
        (SELECT revision FROM lux_state_revisions WHERE owner=$1) AS revision,
        (SELECT pg_column_size(data) FROM lux_records WHERE owner=$1 AND kind='run' AND id=$2) AS run_bytes`,
      [store.owner, run.id],
    )
  ).rows[0];
const call = async () => {
  const response = await workerAPI(
    new Request("http://lux.local/api/worker/native-browser", {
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
    "native-browser",
  );
  if (response.status !== 200) throw new Error("call " + response.status);
};
// Each rewrite of the run record gives the row a new transaction id (xmin).
const version = async () =>
  (
    await stats.query(
      "SELECT xmin::text AS v FROM lux_records WHERE owner=$1 AND kind='run' AND id=$2",
      [store.owner, run.id],
    )
  ).rows[0].v;
await call(); // Create first-call rows so both sides compare steady state.
// Start from a checkpoint, so both sides pay the same first-write page images.
await stats.query("CHECKPOINT");
const before = await snapshot();
let rewrites = 0;
let current = await version();
for (let index = 0; index < calls; index++) {
  await call();
  const next = await version();
  if (next !== current) rewrites++;
  current = next;
}
const after = await snapshot();
const wal = (
  await stats.query("SELECT pg_wal_lsn_diff($1,$2)::bigint AS bytes", [
    after.lsn,
    before.lsn,
  ])
).rows[0].bytes;
console.log(
  JSON.stringify(
    {
      browserCalls: calls,
      runRecordBytes: after.run_bytes,
      runRecordRewrites: rewrites,
      dashboardMarkerChanges: Number(after.revision) - Number(before.revision),
      walKilobytes: Math.round(Number(wal) / 1024),
      walBytesPerCall: Math.round(Number(wal) / calls),
    },
    null,
    2,
  ),
);
await stats.end();
await database().end();
