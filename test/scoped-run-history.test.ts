// Failures: scoped pages transfer unrelated runs; project/agent predicates drift
// between SQLite and PostgreSQL; repair filtering loses attempts; owner leaks;
// ordering or saved result/error fields change while moving filters into SQL.
import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Pool } from "pg";
import { PostgresStore } from "../src/postgres.ts";
import { Store } from "../src/sqlite-store.ts";
import { projectSchema, agentSchema } from "../src/domain.ts";
import type { Run } from "../src/domain.ts";
import type { Storage } from "../src/storage.ts";
import { regressionDetail } from "../src/regression-tests.ts";
import { repairStatus } from "../src/repair.ts";
import { hostedAPI } from "../src/hosted-api.ts";
import { migrate } from "../scripts/migrate.ts";

async function seed(store: Storage) {
  const project = await store.insert(
    "project",
    projectSchema.parse({ origin: "https://scope.example.test" }),
  );
  const other = await store.insert(
    "project",
    projectSchema.parse({ origin: "https://other.example.test" }),
  );
  const agent = await store.insert("agent", {
    ...agentSchema.parse({ projectId: project.id }),
    nativeRegression: {
      findingId: randomUUID(),
      sourceRunId: randomUUID(),
      expected: "Expected",
      actual: "Actual",
      steps: "Steps",
      surface: project.origin,
      origin: project.origin,
    },
  });
  const otherAgent = await store.insert(
    "agent",
    agentSchema.parse({ projectId: other.id }),
  );
  const selected: Run[] = [];
  for (let i = 0; i < 24; i++) {
    const matching = i < 2;
    const snapshotProject = i < 4 ? project : other;
    const run = await store.insert("run", {
      agentId: matching ? agent.id : otherAgent.id,
      state: "completed",
      phase: "explore",
      snapshot: {
        project: snapshotProject,
        agent: matching ? agent : otherAgent,
      },
      error: "Saved failure context",
      verifierSessionIds: [],
      actions: 0,
      deadline: 0,
      repair:
        i < 4
          ? ({ findingId: randomUUID(), revision: 1 } as Run["repair"])
          : undefined,
      fixResult: {
        status: "fixed",
        evidenceId: randomUUID(),
        observedAt: new Date().toISOString(),
      },
    });
    if (matching) selected.unshift(run);
  }
  return { project, agent, selected };
}

test("local regression and repair histories select only their matching runs", async () => {
  const directory = await mkdtemp(join(tmpdir(), "lux-scoped-history-"));
  const store = new Store(directory);
  try {
    const { project, agent, selected } = await seed(store);
    const list = store.list.bind(store);
    store.list = ((kind) => {
      assert.notEqual(kind, "run", "history must filter inside storage");
      return list(kind);
    }) as typeof store.list;
    const detail = await regressionDetail(store, agent.id);
    assert.deepEqual(
      detail.runs.map((r) => r.id),
      selected.map((r) => r.id),
    );
    assert(
      detail.runs.every(
        (r) => r.result === "passed" && r.reason === "Saved failure context",
      ),
    );
    assert.equal((await repairStatus(store, project.id)).attempts.length, 4);
  } finally {
    store.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test(
  "hosted history API transfers scoped rows without exposing another owner",
  { skip: !process.env.LUX_TEST_DATABASE_URL },
  async () => {
    const url = new URL(process.env.LUX_TEST_DATABASE_URL!);
    assert.match(url.pathname, /^\/lux_test_/);
    const admin = new Pool({ connectionString: url.href });
    const schema = "history_scope_" + randomUUID().replaceAll("-", "");
    await admin.query(`CREATE SCHEMA ${schema}`);
    url.searchParams.set("options", "-c search_path=" + schema);
    const pool = new Pool({ connectionString: url.href });
    const store = new PostgresStore("history-probe", pool);
    try {
      await migrate(pool);
      const { project, agent, selected } = await seed(store);
      const foreign = { ...selected[0]!, id: randomUUID() };
      await pool.query(
        "INSERT INTO lux_records(owner,kind,id,data) VALUES('foreign','run',$1,$2)",
        [foreign.id, JSON.stringify(foreign)],
      );
      let transferred = 0;
      const query = store.query.bind(store);
      store.query = async (sql, values) => {
        const result = await query(sql, values);
        transferred += result.rows.filter(
          (r) => r.data?.agentId && r.data?.snapshot,
        ).length;
        return result;
      };
      const read = async (path: string) => {
        const response = await hostedAPI(
          new Request("https://lux.test/api/v1" + path),
          store.owner,
          { id: "test", owner: store.owner, scopes: ["read"] },
          store,
        );
        assert.equal(response.status, 200);
        return response.json();
      };
      const detail = await read(`/regressions/${agent.id}`);
      assert.deepEqual(
        detail.runs.map((r: Run) => r.id),
        selected.map((r) => r.id),
      );
      assert.equal(transferred, 2);
      transferred = 0;
      const repairs = await read(`/projects/${project.id}/repairs`);
      assert.equal(repairs.attempts.length, 4);
      assert.equal(transferred, 4);
      assert(!JSON.stringify(repairs).includes(foreign.id));
      await mkdir("test-results", { recursive: true });
      await writeFile(
        "test-results/scoped-run-history.json",
        JSON.stringify({
          command: "node --test test/scoped-run-history.test.ts",
          accountRuns: 24,
          regressionRowsTransferred: 2,
          repairRowsTransferred: 4,
          foreignRunExcluded: true,
        }) + "\n",
      );
    } finally {
      await pool.end();
      await admin.query(`DROP SCHEMA ${schema} CASCADE`);
      await admin.end();
    }
  },
);
