// Failure cases: a run past its time limit keeps its provider session running
// for an extra dispatch tick before cancellation, and one dispatch tick leaves
// active hosted runs unchecked because it handles a single fixed-size batch.
// Vendors are synthetic; PostgreSQL is real.
import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { Pool } from "pg";
import { migrate } from "../scripts/migrate.ts";
import { database, PostgresStore } from "../src/postgres.ts";
import { agentSchema, projectSchema } from "../src/domain.ts";
import { Runner } from "../src/runner.ts";
import { dispatchVanilla } from "../src/vanilla.ts";
import { AgentsAPI } from "../src/provider.ts";
import { seal } from "../src/secrets.ts";
import { nativeBrowserToken } from "../src/native-browser-access.ts";
import { workerAPI } from "../src/worker-api.ts";

async function account(owner: string, origin = "https://example.com") {
  const store = new PostgresStore(owner);
  await store.query(
    "INSERT INTO lux_openai_keys(owner,value,validated) VALUES($1,$2,true)",
    [owner, seal("sk-test-never-real", `${owner}:openai`)],
  );
  const project = await store.insert(
    "project",
    projectSchema.parse({ origin }),
  );
  const agent = await store.insert(
    "agent",
    agentSchema.parse({
      projectId: project.id,
      mode: "vanilla",
      maxMinutes: 1,
    }),
  );
  return { store, agent };
}

test(
  "hosted dispatch cancels expired runs at once and checks every active run",
  { skip: !process.env.LUX_TEST_DATABASE_URL },
  async (t) => {
    const url = process.env.LUX_TEST_DATABASE_URL!;
    assert.match(new URL(url).pathname, /^\/lux_test_[a-z0-9_]+$/);
    const schema = `latency_${randomUUID().replaceAll("-", "")}`;
    const admin = new Pool({ connectionString: url });
    await admin.query(`CREATE SCHEMA ${schema}`);
    const isolated = new URL(url);
    isolated.searchParams.set("options", `-c search_path=${schema}`);
    process.env.DATABASE_URL = isolated.toString();
    process.env.LUX_ENCRYPTION_KEY = randomBytes(32).toString("base64");
    process.env.LUX_BILLING_MODE = "";
    const pool = database();
    const calls: string[] = [];
    let status = "running";
    t.mock.method(
      globalThis,
      "fetch",
      async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
        const request = new Request(input, init);
        const path = new URL(request.url).pathname;
        assert.equal(new URL(request.url).hostname, "api.openai.com");
        if (path.endsWith("/events")) {
          const body = await request.json();
          const cancel = body.events[0].type.endsWith("cancel");
          calls.push(cancel ? "cancel" : `${request.method} ${path}`);
          status = cancel ? "idle" : "running";
          return Response.json({});
        }
        calls.push(`${request.method} ${path}`);
        if (path.endsWith("/turns"))
          return Response.json({ data: [], has_more: false });
        return Response.json({ id: "session-latency", status, usage: null });
      },
    );
    const api = new AgentsAPI("sk-test-never-real");
    try {
      await migrate(pool);

      // An expired run is cancelled in the same tick that notices the limit.
      const owner = `clerk:latency_${randomUUID()}`;
      const { store, agent } = await account(owner);
      const run = await new Runner(store).startRun(agent.id);
      await dispatchVanilla(5, true, api);
      assert.equal((await store.get("run", run.id)).state, "running");
      const attached = await store.get("run", run.id);
      await workerAPI(
        new Request("https://lux.test/api/worker/native-browser", {
          method: "POST",
          headers: {
            authorization: `Bearer ${nativeBrowserToken(owner, attached)}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({
            runId: run.id,
            requestId: randomUUID(),
            method: "bootstrap",
            args: [],
          }),
        }),
        "native-browser",
      );
      await store.update("run", run.id, { deadline: Date.now() - 1 });
      calls.length = 0;
      await dispatchVanilla(5, true, api);
      const afterExpiry = await store.get("run", run.id);
      assert.equal(afterExpiry.state, "stopping");
      assert.equal(afterExpiry.stopReason, "Time limit reached");
      const cancelledInExpiryTick = calls.includes("cancel");
      assert(cancelledInExpiryTick, "The expiry tick must cancel the session.");
      await dispatchVanilla(5, false, api);
      const ticksToStopped = 2;
      assert.equal((await store.get("run", run.id)).state, "stopped");

      // One dispatch call checks more active runs than a single batch holds.
      const paused: { store: PostgresStore; id: string }[] = [];
      for (let index = 0; index < 7; index++) {
        const next = await account(
          `clerk:latency_batch_${randomUUID()}`,
          `https://batch-${index}.example.com`,
        );
        const started = await new Runner(next.store).startRun(next.agent.id);
        await next.store.update("run", started.id, { state: "paused" });
        paused.push({ store: next.store, id: started.id });
      }
      const before = Date.now();
      await dispatchVanilla(5, false, api);
      const checked = (
        await Promise.all(
          paused.map(({ store: owned, id }) => owned.get("run", id)),
        )
      ).filter((item) => (item.vanillaCheckedAt ?? 0) >= before).length;
      assert.equal(checked, paused.length);

      await mkdir("test-results/hosted-dispatch-latency", { recursive: true });
      await writeFile(
        "test-results/hosted-dispatch-latency/receipt.json",
        JSON.stringify(
          {
            passed: true,
            cancelledInExpiryTick,
            ticksToStopped,
            activeRuns: paused.length,
            batchSize: 5,
            checkedInOneDispatch: checked,
          },
          null,
          2,
        ),
      );
    } finally {
      await pool.end();
      await admin.query(`DROP SCHEMA ${schema} CASCADE`);
      await admin.end();
    }
  },
);
