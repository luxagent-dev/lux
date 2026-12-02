// Failures: paused polling invalidates workspace state, changes content timestamps,
// hides reconciliation failures from run readers, suppresses real changes, or a
// repeated migration reinstates the broad revision trigger.
import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { Pool } from "pg";
import { migrate } from "../scripts/migrate.ts";
import { PostgresStore } from "../src/postgres.ts";
import { hostedAPI } from "../src/hosted-api.ts";
import { agentSchema, projectSchema } from "../src/domain.ts";
import { reconcileVanillaRun } from "../src/vanilla.ts";
import { recordNativeProgress } from "../src/operation-backlog.ts";
import type { AgentsAPI } from "../src/provider.ts";

test(
  "run bookkeeping preserves workspace revisions and content timestamps",
  { skip: !process.env.LUX_TEST_DATABASE_URL },
  async () => {
    const url = new URL(process.env.LUX_TEST_DATABASE_URL!);
    assert.match(url.pathname, /^\/lux_test_/);
    const schema = "bookkeeping_" + randomUUID().replaceAll("-", "");
    const admin = new Pool({ connectionString: url.href });
    await admin.query("CREATE SCHEMA " + schema);
    url.searchParams.set("options", "-c search_path=" + schema);
    const pool = new Pool({ connectionString: url.href });
    process.env.LUX_CSRF_SECRET = "synthetic-bookkeeping-secret";
    const store = new PostgresStore("bookkeeping:test", pool);
    try {
      await migrate(pool);
      const project = await store.insert(
        "project",
        projectSchema.parse({ origin: "https://example.test" }),
      );
      const agent = await store.insert(
        "agent",
        agentSchema.parse({ projectId: project.id }),
      );
      const run = await store.insert("run", {
        agentId: agent.id,
        snapshot: { project, agent },
        execution: "openai_hosted",
        state: "paused",
        phase: "explore",
        actions: 0,
        verifierSessionIds: [],
        deadline: Date.now() + 600000,
        cleanPasses: 0,
        discoveryVersion: 1,
      });
      const updatedAt = "2026-01-01T00:00:00.000Z";
      await store.query(
        "UPDATE lux_records SET data=data || $3::jsonb WHERE owner=$1 AND id=$2",
        [store.owner, run.id, { updatedAt }],
      );
      const get = async (path: string) => {
        const response = await hostedAPI(
          new Request("https://lux.test" + path),
          store.owner,
          undefined,
          store,
        );
        assert.equal(response.status, 200);
        return response.json();
      };
      const state = await get("/api/state");
      const detail = await get(`/api/runs/${run.id}/revision`);
      const provider = new Proxy(
        {},
        {
          get: () => {
            throw new Error("Paused reconciliation must not call the provider");
          },
        },
      ) as AgentsAPI;
      await reconcileVanillaRun(store, run.id, provider);
      assert.deepEqual(
        await get("/api/state?revision=" + encodeURIComponent(state.revision)),
        { revision: state.revision, unchanged: true },
      );
      const current = await store.get("run", run.id);
      assert.equal(current.updatedAt, updatedAt);
      assert(current.nativeLastReconciledAt);
      assert(current.vanillaCheckedAt);
      const reconciled = await get(`/api/runs/${run.id}/revision`);
      assert.notEqual(
        reconciled.revision,
        detail.revision,
        "Run diagnostics must still notice reconciliation updates",
      );
      await recordNativeProgress(store, run.id, false);
      assert.notEqual(
        (await get(`/api/runs/${run.id}/revision`)).revision,
        reconciled.revision,
      );
      assert.deepEqual(
        await get("/api/state?revision=" + encodeURIComponent(state.revision)),
        { revision: state.revision, unchanged: true },
      );
      await store.query(
        "UPDATE lux_records SET data=data || '{\"repairFeedbackCheckedAt\":123}'::jsonb WHERE owner=$1 AND id=$2",
        [store.owner, run.id],
      );
      assert.deepEqual(
        await get("/api/state?revision=" + encodeURIComponent(state.revision)),
        { revision: state.revision, unchanged: true },
      );
      await migrate(pool);
      assert.deepEqual(
        await get("/api/state?revision=" + encodeURIComponent(state.revision)),
        { revision: state.revision, unchanged: true },
      );
      await store.update("run", run.id, { stopReason: "Paused for review" });
      const changed = await get("/api/state");
      assert.notEqual(changed.revision, state.revision);
      assert.notEqual((await store.get("run", run.id)).updatedAt, updatedAt);
      await store.update("run", run.id, {
        actions: 1,
        vanillaCheckedAt: Date.now(),
      });
      assert.notEqual((await get("/api/state")).revision, changed.revision);
      await mkdir("test-results", { recursive: true });
      await writeFile(
        "test-results/run-bookkeeping.json",
        JSON.stringify(
          {
            command:
              "LUX_TEST_DATABASE_URL=<disposable database> node --import ./test/offline-openai.ts --test test/run-bookkeeping.test.ts",
            pausedWorkspaceUnchanged: true,
            contentTimestampPreserved: true,
            diagnosticsStillInvalidate: true,
            failureStillVisible: true,
            mixedContentChangesInvalidate: true,
            migrationRepeatable: true,
          },
          null,
          2,
        ),
      );
    } finally {
      await pool.end();
      await admin.query("DROP SCHEMA " + schema + " CASCADE");
      await admin.end();
    }
  },
);
