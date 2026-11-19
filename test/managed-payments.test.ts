// Saved billing fixtures retain their original model and rates after default changes.
import { modelPrice } from "../src/models.ts";
const MODEL = "gpt-6-luna";
const MODEL_PRICE = modelPrice(MODEL);
// Failure cases: payment changes the agent or tools, prepaid falls back to
// Responses, a large tool result fails locally, missing usage allows more work,
// an uncertain create is repeated, or settlement charges more than the reserve.
import assert from "node:assert/strict";
import test from "node:test";
import { randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { Pool } from "pg";
import { migrate } from "../scripts/migrate.ts";
import { PostgresStore } from "../src/postgres.ts";
import { accountProvider } from "../src/account-openai.ts";
import { AgentsAPI } from "../src/provider.ts";
import { Runner } from "../src/runner.ts";
import { enforceCostBudget } from "../src/worker-api.ts";
import { agentSchema, projectSchema } from "../src/domain.ts";
import type { Run } from "../src/domain.ts";
import { recordModelUsage } from "../src/costs.ts";
import { reservePrepaid, settlePrepaid } from "../src/prepaid.ts";
import { seal } from "../src/secrets.ts";

test(
  "saved prepaid and customer-key sessions use the same managed agent execution",
  {
    skip: !process.env.LUX_TEST_DATABASE_URL,
  },
  async (t) => {
    const previous = { ...process.env };
    const schema = `managed_${randomUUID().replaceAll("-", "")}`;
    const admin = new Pool({
      connectionString: process.env.LUX_TEST_DATABASE_URL,
    });
    await admin.query(`CREATE SCHEMA ${schema}`);
    const url = new URL(process.env.LUX_TEST_DATABASE_URL!);
    url.searchParams.set("options", `-c search_path=${schema}`);
    const pool = new Pool({ connectionString: url.toString() });
    Object.assign(process.env, {
      LUX_RUNTIME: "hosted",
      LUX_BILLING_MODE: "prepaid",
      OPENAI_API_KEY: "sk-managed-platform",
      LUX_ENCRYPTION_KEY: Buffer.alloc(32, 7).toString("base64"),
    });
    const store = new PostgresStore(`clerk:managed-${randomUUID()}`, pool);
    const calls: { path: string; key: string | null; body: any }[] = [];
    let loseResponse = false;
    let rejectCreate = false;
    t.mock.method(
      globalThis,
      "fetch",
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const request = new Request(input, init);
        const path = new URL(request.url).pathname;
        assert.equal(new URL(request.url).origin, "https://api.openai.com");
        assert(!path.includes("responses"));
        const body = await request.json();
        calls.push({ path, key: request.headers.get("authorization"), body });
        if (loseResponse) throw new Error("Lost create response");
        if (rejectCreate)
          return Response.json(
            {
              error: {
                message: "Provider rejected session",
                type: "invalid_request_error",
              },
            },
            { status: 400 },
          );
        return Response.json(
          path.endsWith("/sessions")
            ? {
                id: `session_${randomUUID()}`,
                status: "idle",
                agent: body.agent,

                metadata: body.metadata,
                usage: {
                  input_tokens: 100,
                  output_tokens: 20,
                  total_tokens: 120,
                },
              }
            : { object: "list", data: [] },
        );
      },
    );
    try {
      await migrate(pool);
      const project = await store.insert(
        "project",
        projectSchema.parse({ origin: "https://example.com" }),
      );
      const agent = await store.insert(
        "agent",
        agentSchema.parse({
          mode: "first",
          projectId: project.id,
          maxMinutes: 1,
          maxCostCents: 100,
        }),
      );
      await store.query(
        "INSERT INTO lux_openai_keys(owner,value,validated) VALUES($1,$2,true)",
        [store.owner, seal("sk-managed-customer", `${store.owner}:openai`)],
      );
      await store.query(
        "INSERT INTO lux_prepaid_accounts(owner,metronome_customer_id,metronome_contract_id,available_usd_micros) VALUES($1,$2,$3,1000000)",
        [store.owner, randomUUID(), randomUUID()],
      );
      const base = {
        agentId: agent.id,
        snapshot: { agent, project },
        model: MODEL,
        phase: "explore" as const,
        state: "running" as const,
        cleanPasses: 0,
        discoveryVersion: 0,
        actions: 0,
        createdAt: new Date().toISOString(),
        deadline: Date.now() + 60000,
        verifierSessionIds: [],
      };
      const runs = [];
      for (const mode of ["customer_key", "prepaid"] as const) {
        let run = await store.insert("run", {
          ...base,
          billing: {
            mode,
            modelPayer: "customer",
            markupPercent: mode === "prepaid" ? 30 : 0,
            budgetIncludesMarkup: true,
            ...(mode === "prepaid" ? { usageVersion: 3 } : {}),
            modelPrice: MODEL_PRICE,
          },
        } as Omit<Run, "id" | "updatedAt">);
        if (mode === "prepaid") run = await reservePrepaid(store, run);
        run = await store.get("run", run.id);
        await store.query(
          "INSERT INTO lux_reservations(owner,run_id,attempt_id,month,reserved_minutes,worker_nanos_per_second,worker_estimated_usd_micros,charged_minutes,settled_at) VALUES($1,$2,$3,'2026-10-01',1,8570,1000,1,now())",
          [store.owner, run.id, randomUUID()],
        );
        const api = await accountProvider(store, false, run);
        assert.equal(api.constructor, AgentsAPI);
        const session = await api.create(
          new Runner(store).instructions(run),
          new Runner(store).tools(run),
          "Read the page",
          run.id,
          randomUUID(),
        );
        const call = calls.at(-1)!;
        assert.equal(call.path, "/v1/agents/sessions");
        assert.equal(
          call.key,
          mode === "prepaid"
            ? "Bearer sk-managed-platform"
            : "Bearer sk-managed-customer",
        );
        assert.equal(call.body.spend_control, undefined);
        await api.result(
          session.id,
          {
            type: "function_call",
            turn_id: "turn_test",
            call_id: "call_test",
            name: "browser",
            arguments: {},
          },
          { success: true, output: "x".repeat(300000) },
        );
        assert.equal(calls.at(-1)!.body.events[0].output.length, 300000);
        await api.cancel(session.id);
        await store.query(
          "INSERT INTO lux_sessions(session_id,run_id,owner,closed) VALUES($1,$2,$3,true)",
          [session.id, run.id, store.owner],
        );
        await recordModelUsage(
          store,
          run,
          randomUUID(),
          session.id,
          "__session__",
          "idle",
          session.usage,
        );
        if (mode === "prepaid") {
          await settlePrepaid(store, run);
          await settlePrepaid(store, run);
          const receipt = (
            await store.query(
              "SELECT * FROM lux_prepaid_reservations WHERE run_id=$1",
              [run.id],
            )
          ).rows[0];
          assert(receipt.settled_at);
          assert.equal(Number(receipt.charged_usd_micros), 1326);
          assert.equal(
            (
              await store.query(
                "SELECT * FROM lux_metronome_usage_events WHERE run_id=$1",
                [run.id],
              )
            ).rowCount,
            1,
          );
          // Unknown usage must stop a new session, without a provider request.
          await store.query(
            "UPDATE lux_model_usage SET state='unknown',estimated_usd_micros=NULL WHERE run_id=$1",
            [run.id],
          );
          const count = calls.length;
          await assert.rejects(enforceCostBudget(store, run), /cost|usage/i);
          assert.equal(calls.length, count);
        }
        runs.push({
          run,
          agent: call.body.agent,
          environment: call.body.environment,
        });
      }
      // Late managed usage must not debit more credits than were reserved.
      await store.query(
        "UPDATE lux_prepaid_accounts SET available_usd_micros=2000000 WHERE owner=$1",
        [store.owner],
      );
      let overrun = await store.insert("run", {
        ...base,
        billing: runs[1]!.run.billing,
      });
      overrun = await reservePrepaid(store, overrun);
      await store.query(
        "INSERT INTO lux_reservations(owner,run_id,attempt_id,month,reserved_minutes,worker_nanos_per_second,worker_estimated_usd_micros,charged_minutes,settled_at) VALUES($1,$2,$3,'2026-10-01',1,8570,2000000,1,now())",
        [store.owner, overrun.id, randomUUID()],
      );
      await settlePrepaid(store, overrun);
      await settlePrepaid(store, overrun);
      const capped = (
        await store.query(
          "SELECT charged_usd_micros,uncovered_usd_micros FROM lux_prepaid_reservations WHERE run_id=$1",
          [overrun.id],
        )
      ).rows[0];
      assert.equal(Number(capped.charged_usd_micros), 1000000);
      assert.equal(Number(capped.uncovered_usd_micros), 1600000);
      const events = (
        await store.query(
          "SELECT event FROM lux_metronome_usage_events WHERE run_id=$1",
          [overrun.id],
        )
      ).rows;
      assert.equal(events.length, 1);
      assert.equal(events[0].event.properties.charged_usd_micros, 1000000);
      assert.deepEqual(runs[0]!.agent, runs[1]!.agent);
      assert.deepEqual(runs[0]!.environment, runs[1]!.environment);
      const api = await accountProvider(store, false, runs[0]!.run);
      loseResponse = true;
      let count = calls.length;
      await assert.rejects(
        api.create("Task", [], "Input", runs[0]!.run.id, randomUUID()),
        /Lost create response|Connection error/,
      );
      assert.equal(calls.length, count + 1);
      loseResponse = false;
      rejectCreate = true;
      count = calls.length;
      await assert.rejects(
        api.create("Task", [], "Input", runs[0]!.run.id, randomUUID()),
        /Provider rejected session/,
      );
      assert.equal(calls.length, count + 1);
      await mkdir("test-results/managed-payments", { recursive: true });
      await writeFile(
        "test-results/managed-payments/receipt.json",
        JSON.stringify(
          {
            passed: true,
            sameAgent: true,
            managedEndpoint: true,
            largeToolResult: true,
            noFallback: true,
            settledOnce: true,
            runs: runs.map((x) => x.run.id),
          },
          null,
          2,
        ),
      );
    } finally {
      await pool.end();
      await admin.query(`DROP SCHEMA ${schema} CASCADE`);
      await admin.end();
      for (const name of Object.keys(process.env))
        if (!(name in previous)) delete process.env[name];
      Object.assign(process.env, previous);
    }
  },
);
