// Failures: a regression test's history downloads every run in full; the
// smaller read loses a field, so a result, reason or comparison changes; an
// unfinished run, one with an uncertain write or one without a result reads
// differently; another test's or account's runs appear; the order changes.
import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performanceDatabase } from "./performance-database.ts";
import { database, PostgresStore } from "../src/postgres.ts";
import { Store } from "../src/sqlite-store.ts";
import { regressionDetail } from "../src/regression-tests.ts";
import { agentSchema, projectSchema } from "../src/domain.ts";
import type { Agent, Run } from "../src/domain.ts";
import type { Storage } from "../src/storage.ts";

const evidenceId = randomUUID();
const comparison = { kind: "text", expected: "Paid", actual: "Failed" };
// Each saved run beside the history entry it must produce.
const cases: [Record<string, unknown>, Record<string, unknown>][] = [
  [
    { state: "completed", fixResult: { status: "fixed", evidenceId } },
    { state: "completed", result: "passed", evidenceId },
  ],
  [
    {
      state: "completed",
      fixResult: { status: "still_failing", evidenceId, comparison },
    },
    { state: "completed", result: "failed", evidenceId, comparison },
  ],
  [
    {
      state: "completed",
      uncertainWrite: true,
      fixResult: { status: "fixed", evidenceId },
    },
    { state: "completed", result: "blocked", evidenceId },
  ],
  [
    { state: "failed", error: "Site is down", stopReason: "Setup failed" },
    { state: "failed", result: "blocked", reason: "Site is down" },
  ],
  [
    { state: "stopped", error: "", stopReason: "Stopped by you" },
    { state: "stopped", result: "blocked", reason: "Stopped by you" },
  ],
  [{ state: "running" }, { state: "running", result: "pending" }],
];

async function check(store: Storage) {
  const project = await store.insert(
    "project",
    projectSchema.parse({ origin: "https://shop.test" }),
  );
  const agents: Agent[] = [];
  for (let index = 0; index < 2; index++)
    agents.push(
      await store.insert("agent", {
        ...agentSchema.parse({ projectId: project.id, mode: "vanilla" }),
        nativeRegression: { findingId: randomUUID() },
      } as unknown as Agent),
    );
  const [agent, other] = agents as [Agent, Agent];
  const save = (agentId: string, data: Record<string, unknown>) =>
    store.insert("run", {
      agentId,
      snapshot: { agent, project },
      vanillaResult: "x".repeat(8000),
      ...data,
    } as unknown as Run);
  const expected: unknown[] = [];
  for (const [data, entry] of cases) {
    const run = await save(agent.id, data);
    await save(other.id, data);
    expected.unshift({
      id: run.id,
      createdAt: run.createdAt,
      ...entry,
      exportUrl: `/api/v1/runs/${run.id}/export`,
    });
  }
  const read = async () =>
    JSON.parse(
      JSON.stringify((await regressionDetail(store, agent.id)).runs),
    ) as unknown[];
  assert.deepEqual(await read(), expected);
  return { read, save: () => save(agent.id, cases[1]![0]) };
}

test("a local regression test lists each run's result", async () => {
  const directory = await mkdtemp(join(tmpdir(), "lux-regression-history-"));
  const store = new Store(directory);
  try {
    await check(store);
  } finally {
    store.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test(
  "a regression test's history reads only what it shows",
  { timeout: 120000 },
  async () => {
    const db = await performanceDatabase();
    process.env.DATABASE_URL = db.url;
    const pool = database();
    try {
      await check(new PostgresStore(`clerk:user_${randomUUID()}`, pool));
      const store = new PostgresStore(`clerk:user_${randomUUID()}`, pool);
      const history = await check(store);
      for (let index = 0; index < 100; index++) await history.save();
      let bytes = 0;
      const query = store.query.bind(store);
      store.query = async (...args: Parameters<typeof query>) => {
        const result = await query(...args);
        bytes += JSON.stringify(result.rows).length;
        return result;
      };
      assert.equal((await history.read()).length, cases.length + 100);
      assert(bytes > 10000, "the history was measured");
      assert(bytes < 100000, `The history read ${bytes} bytes for 106 runs`);
    } finally {
      await pool.end();
      await db.close();
    }
  },
);
