import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile, readdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Pool } from "pg";
import { PostgresStore } from "../src/postgres.ts";
import { Runner } from "../src/runner.ts";
import { agentSchema, projectSchema } from "../src/domain.ts";

test(
  "concurrent PostgreSQL writers retain Stop and cleanup through late provider results",
  { skip: !process.env.LUX_TEST_DATABASE_URL },
  async () => {
    const url = process.env.LUX_TEST_DATABASE_URL!;
    assert.match(new URL(url).pathname, /^\/lux_test_[a-z0-9_]+$/);
    const schema = `transitions_${randomUUID().replaceAll("-", "")}`;
    const admin = new Pool({ connectionString: url });
    const pool = new Pool({
      connectionString: url,
      options: `-c search_path=${schema}`,
    });
    try {
      await admin.query(`CREATE SCHEMA ${schema}`);
      for (const file of (
        await readdir(new URL("../migrations/", import.meta.url))
      )
        .filter((file) => file.endsWith(".sql"))
        .sort())
        await pool.query(
          await readFile(
            new URL(`../migrations/${file}`, import.meta.url),
            "utf8",
          ),
        );
      const store = new PostgresStore("transition-test", pool);
      const other = new PostgresStore(store.owner, pool);
      const project = await store.insert(
        "project",
        projectSchema.parse({ origin: "https://example.test" }),
      );
      const agent = await store.insert(
        "agent",
        agentSchema.parse({ projectId: project.id, task: "Test login" }),
      );
      const run = await new Runner(store).startRun(agent.id);
      await store.update("run", run.id, { state: "running" });
      let entered!: () => void;
      let release!: () => void;
      const enteredPromise = new Promise<void>((resolve) => {
        entered = resolve;
      });
      const releasePromise = new Promise<void>((resolve) => {
        release = resolve;
      });
      const stopping = store.transaction(async () => {
        await store.update("run", run.id, {
          state: "stopping",
          stopReason: "Stopped by user",
        });
        entered();
        await releasePromise;
      });
      await enteredPromise;
      const late = other.update("run", run.id, {
        state: "running",
        sessionId: "late-session",
        sessionCreating: false,
      });
      release();
      await stopping;
      const attached = await late;
      assert.equal(attached.state, "stopping");
      assert.equal(attached.sessionId, "late-session");
      await store.update("run", run.id, { state: "cleaning" });
      assert.equal(
        (await other.update("run", run.id, { state: "running" })).state,
        "cleaning",
      );
      const ended = await store.update("run", run.id, { state: "stopped" });
      const stale = await other.update("run", run.id, {
        state: "running",
        completedAt: new Date(Date.now() + 60000).toISOString(),
      });
      assert.equal(stale.state, "stopped");
      assert.equal(stale.completedAt, ended.completedAt);
      const continuation = {
        number: 1,
        createdAt: new Date().toISOString(),
        actionLimit: 10,
        toolCallLimit: 40,
        minutes: 1,
        maxCostCents: 10,
      };
      assert.equal(
        (await store.update("run", run.id, { state: "queued", continuation }))
          .state,
        "queued",
      );
      await store.update("run", run.id, { state: "stopped" });
      assert.equal(
        (await other.update("run", run.id, { state: "queued", continuation }))
          .state,
        "stopped",
      );
      await store.update("run", run.id, {
        state: "queued",
        continuation: { ...continuation, number: 2 },
        snapshot: {
          ...run.snapshot,
          agent: { ...run.snapshot.agent, mode: "vanilla" },
        },
      });
      await store.update("run", run.id, { state: "stopping" });
      assert.equal(
        (await store.update("run", run.id, { state: "completed" })).state,
        "completed",
      );
      await writeFile(
        join(tmpdir(), "lux-postgres-transition-result.json"),
        JSON.stringify({
          passed: true,
          runId: run.id,
          concurrentStop: attached.state,
          cleanupIdentity: attached.sessionId,
          completedAt: ended.completedAt,
          continuation: "accepted once",
        }) + "\n",
      );
    } finally {
      await pool.end();
      await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
      await admin.end();
    }
  },
);
