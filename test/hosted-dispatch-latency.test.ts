// Failure cases: a run past its time limit keeps its provider session running
// for an extra dispatch tick before cancellation; a run whose agent finished
// waits an extra dispatch tick before its sandbox is removed and it completes;
// a cleanup failure after the report is saved loses the report or skips the
// retry; and one dispatch tick leaves active hosted runs unchecked because it
// handles a single fixed-size batch. Vendors are synthetic; PostgreSQL is real.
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
  "hosted dispatch cleans up finished and expired runs promptly and checks every active run",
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
    let finished = false;
    let sessionId = "session-latency";
    let failDelete = false;
    const usage = {
      input_tokens: 100,
      input_tokens_details: { cached_tokens: 0 },
      output_tokens: 50,
      output_tokens_details: { reasoning_tokens: 0 },
      total_tokens: 150,
    };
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
          return Response.json({
            data: finished
              ? [{ id: "turn-done", status: "completed", usage }]
              : [],
            has_more: false,
          });
        if (path.endsWith("/items"))
          return Response.json({
            data: finished
              ? [
                  {
                    type: "message",
                    role: "assistant",
                    phase: "final_answer",
                    turn_id: "turn-done",
                    content: [
                      {
                        type: "output_text",
                        text: '{"findings":[],"blockers":[]}',
                      },
                    ],
                  },
                ]
              : [],
            has_more: false,
          });
        if (request.method === "DELETE" && failDelete)
          return Response.json({ error: { message: "down" } }, { status: 500 });
        return Response.json({
          id: sessionId,
          status,
          usage: finished ? usage : null,
        });
      },
    );
    const api = new AgentsAPI("sk-test-never-real");
    // Start a hosted run in a new account and open its browser.
    const running = async () => {
      const owner = `clerk:latency_${randomUUID()}`;
      const { store, agent } = await account(owner);
      const run = await new Runner(store).startRun(agent.id);
      await dispatchVanilla(5, true, api);
      const attached = await store.get("run", run.id);
      assert.equal(attached.state, "running");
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
      return { owner, store, run };
    };
    try {
      await migrate(pool);

      // An expired run is cancelled in the same tick that notices the limit.
      const { store, run } = await running();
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

      // A finished agent's sandbox is removed and its run completes in the
      // same tick that reads the final report.
      sessionId = "session-finished";
      status = "running";
      const done = await running();
      finished = true;
      status = "idle";
      calls.length = 0;
      await dispatchVanilla(5, false, api);
      const completed = await done.store.get("run", done.run.id);
      assert.equal(completed.state, "completed");
      assert.equal(completed.stopReason, "Agent finished task");
      assert(calls.includes("DELETE /v1/agents/sessions/session-finished"));
      const messages = (await done.store.forRun("event", done.run.id)).map(
        (event) => event.message,
      );
      assert(
        messages.indexOf("Agent finished its task.") <
          messages.indexOf("Hosted sandbox was removed."),
      );
      const ticksToCompleted = 1;

      // A cleanup failure keeps the saved report and retries on the next tick.
      sessionId = "session-retry";
      finished = false;
      status = "running";
      const retry = await running();
      finished = true;
      status = "idle";
      failDelete = true;
      await dispatchVanilla(5, false, api);
      const pending = await retry.store.get("run", retry.run.id);
      assert.equal(pending.state, "stopping");
      assert.equal(pending.stopReason, "Agent finished task");
      assert.equal(pending.vanillaResult, "No suggested fixes found.");
      failDelete = false;
      await dispatchVanilla(5, false, api);
      assert.equal(
        (await retry.store.get("run", retry.run.id)).state,
        "completed",
      );
      finished = false;
      status = "running";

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
            ticksToCompleted,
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
