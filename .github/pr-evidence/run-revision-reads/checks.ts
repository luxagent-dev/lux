// Seeds one running run with 1,500 trace evidence items and 300 activity
// events, then makes 200 run-page change checks (GET /api/runs/{id}/revision),
// the request an open run page sends every 5 seconds. Prints the database
// pages each check read and its average database time.
import { Pool } from "pg";
import { randomUUID } from "node:crypto";
import { PostgresStore } from "../../../src/postgres.ts";
import { hostedAPI } from "../../../src/hosted-api.ts";
import { agentSchema, projectSchema, MODEL } from "../../../src/domain.ts";

const checks = 200;
const stats = new Pool({ connectionString: process.env.DATABASE_URL, max: 1 });
const store = new PostgresStore("clerk:measure_" + randomUUID());
const project = await store.insert(
  "project",
  projectSchema.parse({ origin: "https://example.com", name: "Measure" }),
);
const agent = await store.insert(
  "agent",
  agentSchema.parse({ projectId: project.id }),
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
});
// About 2,000 characters of model output per trace item. Varied words keep
// PostgreSQL from compressing it far below real output.
const words =
  "account billing cart checkout coupon email error form invoice login order page password payment profile refund report search settings shipping signup total update user".split(
    " ",
  );
let seed = 7;
const text = () =>
  Array.from({ length: 300 }, () => {
    seed = (seed * 1103515245 + 12345) % 2147483648;
    return words[seed % words.length];
  }).join(" ");
const traceId = run.id.replaceAll("-", "");
const rows = [
  ...Array.from({ length: 1500 }, (_, index) => ({
    kind: "evidence",
    data: {
      phase: "explore",
      trace: {
        traceId,
        sessionId: "session-measure",
        itemId: `item-${index}`,
        type: "message",
        output: text(),
      },
    },
  })),
  ...Array.from({ length: 300 }, (_, index) => ({
    kind: "event",
    data: { message: `Step ${index}: ${text().slice(0, 200)}` },
  })),
];
for (const row of rows) {
  const id = randomUUID();
  await stats.query(
    "INSERT INTO lux_records(owner,kind,id,data) VALUES($1,$2,$3,$4)",
    [
      store.owner,
      row.kind,
      id,
      { ...row.data, id, runId: run.id, createdAt: new Date().toISOString() },
    ],
  );
}
await stats.query("VACUUM ANALYZE lux_records");
await stats.query("SELECT pg_stat_statements_reset()");
const revisions = new Set<string>();
const started = performance.now();
for (let index = 0; index < checks; index++) {
  const response = await hostedAPI(
    new Request(`https://lux.test/api/runs/${run.id}/revision`),
    store.owner,
    undefined,
    store,
  );
  if (response.status !== 200)
    throw new Error(`Check failed: ${response.status}`);
  revisions.add(((await response.json()) as { revision: string }).revision);
}
const elapsed = performance.now() - started;
const query = (
  await stats.query(
    `SELECT calls::int, (shared_blks_hit+shared_blks_read)::float8 AS pages,
      mean_exec_time::float8 AS mean_ms
     FROM pg_stat_statements WHERE query LIKE '%related_updated%'`,
  )
).rows[0];
console.log(
  JSON.stringify(
    {
      workload: {
        evidenceItems: 1500,
        activityEvents: 300,
        checks,
      },
      revisionsSeen: revisions.size,
      revisionQuery: {
        calls: query.calls,
        pagesReadPerCheck: Math.round(query.pages / query.calls),
        meanDatabaseMs: Number(query.mean_ms.toFixed(3)),
      },
      meanRequestMs: Number((elapsed / checks).toFixed(3)),
    },
    null,
    2,
  ),
);
await stats.end();
process.exit(0);
