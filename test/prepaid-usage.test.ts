// Failure cases: an unfunded request reaches OpenAI, simultaneous requests spend
// the same reservation, a lost response is retried, worker use is free, unknown
// usage releases credits, a repeated settlement charges twice, or an upgrade
// changes a saved run's model or price.
import assert from "node:assert/strict";
import test from "node:test";
import { randomUUID, randomBytes } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { S3Client } from "@aws-sdk/client-s3";
import { Pool } from "pg";
import { migrate } from "../scripts/migrate.ts";
import { database, PostgresStore } from "../src/postgres.ts";
import { agentSchema, projectSchema } from "../src/domain.ts";
import { enqueue } from "../src/hosted-runs.ts";
import { savedPrepaidRun } from "./saved-prepaid-run.ts";
import { accountProvider } from "../src/account-openai.ts";
import { settlePrepaid } from "../src/prepaid.ts";
import { runCost, accountCost } from "../src/costs.ts";
import { dispatch } from "../src/dispatch.ts";
import type { WorkerHost } from "../src/worker-host.ts";

test(
  "saved prepaid usage settles bounded requests and compute once",
  {
    skip: !process.env.LUX_TEST_DATABASE_URL,
  },
  async (t) => {
    const schema = `paid_${randomUUID().replaceAll("-", "")}`;
    const admin = new Pool({
      connectionString: process.env.LUX_TEST_DATABASE_URL,
    });
    await admin.query(`CREATE SCHEMA ${schema}`);
    const isolated = new URL(process.env.LUX_TEST_DATABASE_URL!);
    isolated.searchParams.set("options", `-c search_path=${schema}`);
    const previous = { ...process.env };
    Object.assign(process.env, {
      DATABASE_URL: isolated.toString(),
      LUX_RUNTIME: "hosted",
      LUX_BILLING_MODE: "prepaid",
      OPENAI_API_KEY: "sk-test-paid",
      LUX_ENCRYPTION_KEY: randomBytes(32).toString("base64"),
      APP_ORIGIN: "https://lux.test",
      STRIPE_SECRET_KEY: "test",
      METRONOME_API_TOKEN: "test",
      STRIPE_WEBHOOK_SECRET: "test",
      LUX_METRONOME_RATE_CARD_ID: randomUUID(),
      LUX_METRONOME_DELIVERY_METHOD_ID: randomUUID(),
      LUX_METRONOME_CREDIT_PRODUCT_ID: randomUUID(),
      LUX_STRIPE_CREDIT_PRODUCT_ID: "prod_test",
      LUX_CSRF_SECRET: "test",
      NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY: "test",
      CLERK_SECRET_KEY: "test",
      CLERK_WEBHOOK_SIGNING_SECRET: "test",
      CRON_SECRET: "test",
      FLY_APP: "test",
      FLY_API_TOKEN: "test",
      FLY_IMAGE: `registry.fly.io/test@sha256:${"a".repeat(64)}`,
      S3_BUCKET: "test",
      AWS_REGION: "us-east-1",
    });
    t.mock.method(S3Client.prototype, "send", async () => ({}));
    let requests = 0;
    let expectedModel: string = "gpt-6-luna";
    let deliveredEvents = 0;
    let verifyCancelledResult = false;
    let loseResponse = false;
    let returnTool = false;
    let opaqueReasoning = false;
    let opaqueStep = 0;
    let imageSeen = false;
    let holdResponse = false;
    let release!: () => void;
    let started!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const requestStarted = new Promise<void>((resolve) => {
      started = resolve;
    });
    t.mock.method(
      globalThis,
      "fetch",
      async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
        const req = new Request(input, init);
        if (req.url.includes("api.stripe.com"))
          return Response.json({ data: [{ type: "card" }] });
        if (req.url === "https://api.metronome.com/v1/ingest") {
          deliveredEvents += (await req.json()).length;
          return Response.json({});
        }
        assert.equal(new URL(req.url).pathname, "/v1/responses");
        const body = await req.json();
        if (verifyCancelledResult) {
          const call = body.input.find(
            (item: any) => item.type === "function_call",
          );
          const result = body.input.find(
            (item: any) =>
              item.type === "function_call_output" &&
              item.call_id === call.call_id,
          );
          assert(
            result,
            "Resume must resolve the cancelled tool call before new input.",
          );
          assert.equal(JSON.parse(result.output).success, false);
          verifyCancelledResult = false;
        }
        for (const item of body.input) {
          if (
            item.type !== "function_call_output" ||
            !Array.isArray(item.output)
          )
            continue;
          const image = item.output.find(
            (part: { type: string }) => part.type === "input_image",
          );
          assert.equal(image?.detail, "high");
          assert.equal(image?.image_url, "data:image/jpeg;base64,/9j/AAAA");
          imageSeen = true;
        }
        assert.equal(body.model, expectedModel);
        assert.equal(body.service_tier, "default");
        assert(body.max_output_tokens > 0 && body.max_output_tokens <= 4096);
        assert(
          body.tools.every(
            (tool: { type: string }) => tool.type === "function",
          ),
        );
        requests++;
        if (loseResponse)
          throw new Error("Lost response after provider acceptance");
        if (holdResponse) {
          started();
          await held;
        }
        const reasoningStep = opaqueReasoning ? opaqueStep++ : -1;
        const output = opaqueReasoning
          ? [
              {
                type: "reasoning",
                id: `rs_${randomUUID()}`,
                summary: [],
                encrypted_content: "opaque",
              },
              ...(reasoningStep < 10
                ? [
                    {
                      type: "function_call",
                      id: `fc_opaque_${reasoningStep}`,
                      call_id: `call_opaque_${reasoningStep}`,
                      name: "read_heading",
                      arguments: "{}",
                      status: "completed",
                    },
                  ]
                : []),
            ]
          : returnTool
            ? [
                {
                  type: "function_call",
                  id: "fc_test",
                  call_id: "call_read",
                  name: "read_heading",
                  arguments: "{}",
                  status: "completed",
                },
              ]
            : [];
        returnTool = false;
        return Response.json({
          id: `resp_${randomUUID()}`,
          status: "completed",
          output,
          usage: {
            input_tokens: reasoningStep === 10 ? 40000 : 100,
            input_tokens_details: { cached_tokens: 0 },
            output_tokens:
              reasoningStep >= 0 && reasoningStep < 10 ? 4096 : 100,
            output_tokens_details: {
              reasoning_tokens:
                reasoningStep >= 0 && reasoningStep < 10 ? 4000 : 0,
            },
            total_tokens:
              reasoningStep === 10 ? 40100 : reasoningStep >= 0 ? 4196 : 200,
          },
        });
      },
    );
    const pool = database();
    const store = new PostgresStore(`clerk:user_paid_${randomUUID()}`, pool);
    try {
      await migrate(pool);
      const project = await store.insert(
        "project",
        projectSchema.parse({ origin: "https://example.com" }),
      );
      const agent = await store.insert(
        "agent",
        agentSchema.parse({
          model: "gpt-6-luna",
          mode: "first",
          projectId: project.id,
          maxMinutes: 1,
          maxCostCents: 10,
        }),
      );
      await store.query(
        "INSERT INTO lux_prepaid_accounts(owner,stripe_customer_id,metronome_customer_id,metronome_contract_id,available_usd_micros) VALUES($1,'cus_test',$2,$3,1000000)",
        [store.owner, randomUUID(), randomUUID()],
      );
      await assert.rejects(
        enqueue(store, agent.id, false, undefined, undefined, "customer_key"),
        { code: "openai_key_required", status: 409 },
      );
      const unfunded = await store.insert(
        "agent",
        agentSchema.parse({
          model: "gpt-6-luna",
          mode: "first",
          projectId: project.id,
          maxMinutes: 20,
          maxCostCents: 1,
        }),
      );
      await assert.rejects(
        enqueue(store, unfunded.id, false, undefined, undefined, "prepaid"),
        /prepaid.*unavailable|spending limit/i,
      );
      assert.equal(requests, 0);
      let run = await savedPrepaidRun(store, agent.id);
      // Existing Responses sessions keep their saved execution and billing contract.
      run = await store.update("run", run.id, {
        billing: { ...run.billing!, usageVersion: 2 },
      });
      assert.equal(run.model, "gpt-6-luna");
      assert.equal(run.billing?.modelPrice.inputMicrosPerMillion, 100000);
      assert.equal(run.billing?.modelPrice.cachedInputMicrosPerMillion, 10000);
      assert.equal(run.billing?.modelPrice.outputMicrosPerMillion, 500000);
      assert.equal(run.billing?.usageVersion, 2);
      const api = await accountProvider(store, false, run);
      const session = await api.create(
        "Read only",
        [],
        "Read the heading",
        run.id,
        randomUUID(),
      );
      assert.equal(requests, 1);
      assert.equal(session.status, "idle");
      await assert.rejects(
        api.message(session.id, "x".repeat(300000)),
        /input|limit|budget/i,
      );
      assert.equal(requests, 1);
      loseResponse = true;
      await assert.rejects(api.message(session.id, "Check once more"));
      const afterLost = requests;
      await assert.rejects(
        api.message(session.id, "Do not retry uncertain work"),
        /pending|unknown|uncertain/i,
      );
      assert.equal(requests, afterLost);
      await settlePrepaid(store, run);
      assert.equal(
        (
          await store.query(
            "SELECT settled_at FROM lux_prepaid_reservations WHERE run_id=$1",
            [run.id],
          )
        ).rows[0].settled_at,
        null,
      );
      // Retain the uncertain request in the receipt. Use another funded run for final settlement.
      const cleanAgent = await store.insert(
        "agent",
        agentSchema.parse({
          model: "gpt-6-luna",
          mode: "first",
          projectId: project.id,
          maxMinutes: 1,
          maxCostCents: 10,
          rules: [{ path: "/other", methods: ["GET"] }],
        }),
      );
      await store.update("run", run.id, { state: "stopped" });
      await store.query("UPDATE lux_jobs SET state='retired' WHERE run_id=$1", [
        run.id,
      ]);
      loseResponse = false;
      let clean = await savedPrepaidRun(store, cleanAgent.id);
      clean = await store.update("run", clean.id, {
        billing: { ...clean.billing!, usageVersion: 2 },
      });
      const savedTerms = {
        model: "gpt-5.6-luna",
        billing: {
          ...clean.billing!,
          modelPrice: {
            version: "gpt-5.6-luna-standard-2026-09-24",
            inputMicrosPerMillion: 200000,
            cachedInputMicrosPerMillion: 20000,
            outputMicrosPerMillion: 1200000,
          },
        },
      };
      await store.update("run", clean.id, savedTerms);
      Object.assign(clean, savedTerms);
      expectedModel = clean.model!;
      const cleanAPI = await accountProvider(store, false, clean);
      returnTool = true;
      const readTools: Parameters<typeof cleanAPI.create>[1] = [
        {
          type: "function",
          name: "read_heading",
          description: "Read a public heading",
          parameters: { type: "object", properties: {} },
        },
      ];
      const finished = await cleanAPI.create(
        "Read only",
        readTools,
        "Read once",
        clean.id,
        randomUUID(),
      );
      assert.equal(finished.agent.model, savedTerms.model);
      assert.equal(finished.required_actions.length, 1);
      const action = finished.required_actions[0];
      assert(action && action.type === "function_call");
      const imageId = randomUUID();
      cleanAPI.readImage = async (id) => {
        assert.equal(id, imageId);
        return { mediaType: "image/jpeg", data: "/9j/AAAA" };
      };
      await cleanAPI.result(finished.id, action, {
        success: true,
        output: "Example Domain",
        imageEvidenceIds: [imageId],
      });
      assert.equal(imageSeen, true);
      assert.equal((await cleanAPI.retrieve(finished.id)).status, "idle");
      returnTool = true;
      const paused = await cleanAPI.create(
        "Read only",
        readTools,
        "Read once",
        clean.id,
        randomUUID(),
      );
      const beforeCancel = requests;
      await cleanAPI.cancel(paused.id);
      assert.equal(
        requests,
        beforeCancel,
        "Cancellation must not request model work.",
      );
      await store.update("run", clean.id, {
        state: "paused",
        remainingMs: 0,
        deadline: Date.now() - 1000,
      });
      await assert.rejects(
        () => cleanAPI.message(paused.id, "No time remains."),
        /run is not active/i,
      );
      assert.equal(requests, beforeCancel);
      await store.update("run", clean.id, { remainingMs: 60000 });
      verifyCancelledResult = true;
      await cleanAPI.message(
        paused.id,
        "Resume; inspect saved evidence before any action.",
      );
      assert.equal(verifyCancelledResult, false);
      await store.update("run", clean.id, {
        state: "queued",
        deadline: clean.deadline,
        remainingMs: undefined,
      });
      await cleanAPI.delete(paused.id);
      holdResponse = true;
      const inFlight = cleanAPI.message(finished.id, "Read once more");
      await requestStarted;
      await assert.rejects(
        cleanAPI.message(finished.id, "Do not spend the same funds twice"),
        /uncertain|pending/i,
      );
      release();
      await inFlight;
      await cleanAPI.delete(finished.id);
      await store.query("UPDATE lux_sessions SET closed=true WHERE run_id=$1", [
        clean.id,
      ]);
      await store.query("UPDATE lux_jobs SET state='retired' WHERE run_id=$1", [
        clean.id,
      ]);
      await store.query(
        "UPDATE lux_reservations SET machine_started_at=now()-interval '60 seconds',machine_stopped_at=now(),worker_estimated_usd_micros=515,charged_minutes=1,settled_at=now() WHERE run_id=$1",
        [clean.id],
      );
      await store.update("run", clean.id, {
        state: "blocked",
      });
      const absentWorkers: WorkerHost = {
        list: async () => [],
        get: async () => null,
        create: async () => assert.fail("Billing cannot create a worker."),
        destroy: async () => assert.fail("The worker is already removed."),
      };
      await dispatch(absentWorkers, undefined, false);
      const first = (
        await store.query(
          "SELECT * FROM lux_prepaid_reservations WHERE run_id=$1",
          [clean.id],
        )
      ).rows[0];
      assert(
        first.settled_at,
        "Known use must settle after worker removal, including a blocked run.",
      );
      assert.equal(deliveredEvents, 1);
      await settlePrepaid(store, clean);
      const second = (
        await store.query(
          "SELECT * FROM lux_prepaid_reservations WHERE run_id=$1",
          [clean.id],
        )
      ).rows[0];
      assert.deepEqual(first, second);
      assert.equal(
        Number(first.charged_usd_micros),
        Math.ceil(700 * 1.3) + Math.ceil(515 * 1.3),
      );
      assert.equal(Number(first.uncovered_usd_micros), 0);
      const cost = await runCost(store, await store.get("run", clean.id));
      assert.equal(cost.worker.payer, "customer");
      assert.equal(
        (await accountCost(store)).workerEstimatedMicros,
        Math.ceil(515 * 1.3),
      );
      assert.equal(
        cost.prepaid?.chargedMicros,
        Number(first.charged_usd_micros),
      );
      assert(
        cost.prepaid?.requests.every(
          (row) =>
            row.state === "settled" && row.actual_micros! <= row.ceiling_micros,
        ),
      );
      assert.equal((await store.get("run", clean.id)).state, "blocked");
      await store.update("run", clean.id, {
        state: "failed",
        completedAt: new Date().toISOString(),
      });
      const longAgent = await store.insert(
        "agent",
        agentSchema.parse({
          model: "gpt-6-luna",
          mode: "first",
          projectId: project.id,
          maxMinutes: 1440,
          maxCostCents: 10,
        }),
      );
      const funded = await savedPrepaidRun(store, longAgent.id);
      assert(funded.snapshot.agent.maxMinutes < 1440);
      assert(funded.snapshot.agent.maxMinutes >= 1);
      assert(
        funded.deadline <=
          Date.now() + funded.snapshot.agent.maxMinutes * 60000,
      );
      await store.update("run", funded.id, { state: "stopped" });
      await store.query("UPDATE lux_jobs SET state='retired' WHERE run_id=$1", [
        funded.id,
      ]);
      const opaqueAgent = await store.insert(
        "agent",
        agentSchema.parse({
          model: "gpt-6-luna",
          mode: "first",
          projectId: project.id,
          maxMinutes: 1,
          maxCostCents: 20,
          rules: [{ path: "/opaque", methods: ["GET"] }],
        }),
      );
      let opaqueRun = await savedPrepaidRun(store, opaqueAgent.id);
      opaqueRun = await store.update("run", opaqueRun.id, {
        billing: { ...opaqueRun.billing!, usageVersion: 2 },
      });
      expectedModel = opaqueRun.model!;
      const opaqueAPI = await accountProvider(store, false, opaqueRun);
      opaqueReasoning = true;
      holdResponse = false;
      const opaqueSession = await opaqueAPI.create(
        "Read only",
        readTools,
        "Read once",
        opaqueRun.id,
        randomUUID(),
      );
      for (let index = 0; index < 10; index++) {
        const call = (await opaqueAPI.retrieve(opaqueSession.id))
          .required_actions[0];
        assert(call?.type === "function_call");
        await opaqueAPI.result(opaqueSession.id, call, {
          success: true,
          output: "Example Domain",
        });
      }
      const opaqueRequests = (
        await store.query(
          "SELECT ceiling_micros,actual_micros,state FROM lux_funded_requests WHERE run_id=$1",
          [opaqueRun.id],
        )
      ).rows;
      assert.equal(opaqueRequests.length, 11);
      assert(
        opaqueRequests.every(
          (row) =>
            row.state === "settled" &&
            Number(row.actual_micros) <= Number(row.ceiling_micros),
        ),
      );
      await mkdir("test-results/prepaid-usage", { recursive: true });
      await writeFile(
        "test-results/prepaid-usage/acceptance.json",
        JSON.stringify(
          {
            command: "node --test test/prepaid-usage.test.ts",
            transport:
              "synthetic vendor responses; real PostgreSQL and production billing code",
            requests,
            uncertainReservationRetained: true,
            cancelledToolsResumable: true,
            pausedInputAccepted: true,
            expiredPauseRejected: true,
            savedModelAndPricesPreserved: true,
            opaqueReasoningRequests: opaqueRequests,
            blockedRunSettled: true,
            metronomeEventsDelivered: deliveredEvents,
            settlement: first,
            cost,
          },
          null,
          2,
        ),
      );
    } finally {
      await pool.end();
      await admin.query(`DROP SCHEMA ${schema} CASCADE`);
      await admin.end();
      for (const key of Object.keys(process.env))
        if (!(key in previous)) delete process.env[key];
      Object.assign(process.env, previous);
    }
  },
);
