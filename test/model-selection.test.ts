// Failure cases: unsupported models are accepted, model access fails after funds
// are reserved, prices use Luna rates, edits change saved runs, or costly calls
// exceed the reservation. This test uses real PostgreSQL and synthetic vendors.
import assert from "node:assert/strict";
import test from "node:test";
import { randomUUID, randomBytes } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { S3Client } from "@aws-sdk/client-s3";
import { settlePrepaid } from "../src/prepaid.ts";
import { Pool } from "pg";
import { migrate } from "../scripts/migrate.ts";
import { database, PostgresStore } from "../src/postgres.ts";
import { projectSchema } from "../src/domain.ts";
import { enqueue } from "../src/hosted-runs.ts";
import { accountProvider, checkModelAccess } from "../src/account-openai.ts";
import { savedPrepaidRun } from "./saved-prepaid-run.ts";
import { hostedAPI, csrf } from "../src/hosted-api.ts";
import { seal } from "../src/secrets.ts";

test(
  "model selection reaches admission, provider sessions, and saved prices",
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
    const requests: string[] = [];
    let rejected = "";
    t.mock.method(
      globalThis,
      "fetch",
      async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
        const req = new Request(input, init);
        if (req.url.includes("api.stripe.com"))
          return Response.json({ data: [{ type: "card" }] });
        if (req.url === "https://api.metronome.com/v1/ingest")
          return Response.json({});
        if (req.method === "GET" && req.url.includes("/models/")) {
          const id = req.url.split("/").at(-1)!;
          return id === rejected
            ? Response.json(
                {
                  error: {
                    message: "Unavailable",
                    type: "invalid_request_error",
                    code: "model_not_found",
                  },
                },
                { status: 404 },
              )
            : Response.json({
                id,
                object: "model",
                owned_by: "test",
                created: 0,
              });
        }
        assert.equal(req.url, "https://api.openai.com/v1/responses");
        const body = await req.json();
        requests.push(body.model);
        return Response.json({
          id: randomUUID(),
          object: "response",
          created_at: 1,
          status: "completed",
          model: body.model,
          output: [],
          usage: {
            input_tokens: 100,
            input_tokens_details: { cached_tokens: 0 },
            output_tokens: 100,
            output_tokens_details: { reasoning_tokens: 0 },
            total_tokens: 200,
          },
        });
      },
    );
    const pool = database();
    const store = new PostgresStore(`clerk:user_models_${randomUUID()}`, pool);
    const rows: unknown[] = [];
    try {
      await migrate(pool);
      await store.query(
        "INSERT INTO lux_openai_keys(owner,value,validated) VALUES($1,$2,true)",
        [store.owner, seal("sk-test-models", `${store.owner}:openai`)],
      );
      await store.query(
        "INSERT INTO lux_prepaid_accounts(owner,stripe_customer_id,metronome_customer_id,metronome_contract_id,available_usd_micros) VALUES($1,'cus_test',$2,$3,10000000)",
        [store.owner, randomUUID(), randomUUID()],
      );
      const project = await store.insert(
        "project",
        projectSchema.parse({ origin: "https://example.com" }),
      );
      const api = async (path: string, body: unknown, method = "POST") =>
        hostedAPI(
          new Request(`https://lux.test/api${path}`, {
            method,
            headers: {
              origin: "https://lux.test",
              "content-type": "application/json",
              "x-lux-csrf": csrf(store.owner),
            },
            body: JSON.stringify(body),
          }),
          store.owner,
        );
      const invalid = await api("/agents", {
        projectId: project.id,
        model: "unapproved-model",
      }).catch((e) => e);
      assert(invalid instanceof Error || invalid.status >= 400);
      for (const [model, input, cached, output] of [
        ["gpt-6-luna", 100000, 10000, 500000],
        ["gpt-6.2-sol", 2000000, 100000, 10000000],
        ["gpt-6.1-sol", 2000000, 100000, 10000000],
        ["gpt-6.1-terra", 1000000, 50000, 5000000],
      ] as const) {
        const response = await api("/agents", {
          projectId: project.id,
          mode: "first",
          model,
          maxMinutes: 1,
          maxCostCents: 100,
        });
        assert.equal(response.status, 201);
        const agent = await response.json();
        assert.equal(agent.model, model);
        const before = await store.query(
          "SELECT available_usd_micros FROM lux_prepaid_accounts WHERE owner=$1",
          [store.owner],
        );
        {
          rejected = model;
          const preflight = await (
            await api(`/agents/${agent.id}/preflight`, {})
          ).json();
          assert.equal(preflight.ready, false);
          assert(
            preflight.checks.some(
              (c: any) =>
                c.label === "OpenAI access" &&
                c.status === "fail" &&
                c.detail.includes(model),
            ),
          );
          await assert.rejects(
            checkModelAccess(store, model, "customer_key"),
            new RegExp(model),
          );
          await assert.rejects(
            enqueue(store, agent.id, false, undefined, undefined, "prepaid"),
            /prepaid.*unavailable|spending limit/i,
          );
          assert.deepEqual(
            (
              await store.query(
                "SELECT available_usd_micros FROM lux_prepaid_accounts WHERE owner=$1",
                [store.owner],
              )
            ).rows,
            before.rows,
          );
          rejected = "";
        }
        const preflight = await (
          await api(`/agents/${agent.id}/preflight`, {})
        ).json();
        assert.equal(preflight.ready, true);
        assert(
          preflight.checks.some(
            (c: any) => c.label === "OpenAI access" && c.status === "pass",
          ),
        );
        assert.equal(preflight.model, model);
        await assert.rejects(
          enqueue(store, agent.id, false, undefined, undefined, "prepaid"),
          /prepaid.*unavailable|spending limit/i,
        );
        const run = await savedPrepaidRun(store, agent.id);
        assert.equal(run.model, model);
        assert.deepEqual(
          [
            run.billing?.modelPrice.inputMicrosPerMillion,
            run.billing?.modelPrice.cachedInputMicrosPerMillion,
            run.billing?.modelPrice.outputMicrosPerMillion,
          ],
          [input, cached, output],
        );
        const provider = await accountProvider(store, false, run);
        const session = await provider.create(
          "Read only",
          [],
          "Read the heading",
          run.id,
          randomUUID(),
        );
        assert.equal(session.agent.model, model);
        assert.equal(requests.at(-1), model);
        await store.update("agent", agent.id, { model: "gpt-6-luna" });
        await provider.message(session.id, "Check again");
        assert.equal(requests.at(-1), model);
        const saved = await store.get("run", run.id);
        assert.equal(saved.model, model);
        assert.equal(saved.billing?.modelPrice.inputMicrosPerMillion, input);
        const calls = requests.length;
        await assert.rejects(
          provider.message(session.id, "x".repeat(300000)),
          /input|limit|budget/i,
        );
        assert.equal(requests.length, calls);
        rows.push({
          model,
          prices: run.billing?.modelPrice,
          modelPreserved: true,
          accessChecked: true,
        });
        await store.update("run", run.id, { state: "stopped" });
        await store.query(
          "UPDATE lux_jobs SET state='retired' WHERE run_id=$1",
          [run.id],
        );
        await store.query(
          "UPDATE lux_sessions SET closed=true WHERE run_id=$1",
          [run.id],
        );
        await store.query(
          "UPDATE lux_reservations SET settled_at=now(),charged_minutes=0,worker_estimated_usd_micros=0 WHERE run_id=$1",
          [run.id],
        );
        await settlePrepaid(store, await store.get("run", run.id));
        const charged = await store.query(
          "SELECT charged_usd_micros,settled_at FROM lux_prepaid_reservations WHERE run_id=$1",
          [run.id],
        );
        assert(charged.rows[0].settled_at);
        assert.equal(
          Number(charged.rows[0].charged_usd_micros),
          Math.ceil(((2 * 100 * (input + output)) / 1000000) * 1.3),
        );
      }
      // Exercise the real Lux API contract used by release acceptance. Creating
      // an agent leaves model unset; preflight resolves it, and PUT replaces
      // the full agent settings. Admission must preserve the cheaper model.
      process.env.LUX_BILLING_MODE = "customer_key";
      await store.query(
        "INSERT INTO lux_openai_keys(owner,value,validated) VALUES($1,$2,true) ON CONFLICT(owner) DO UPDATE SET value=EXCLUDED.value,validated=true",
        [store.owner, seal("sk-test-release", `${store.owner}:openai`)],
      );
      const created = await api("/agents", {
        projectId: project.id,
        mode: "coverage",
        maxMinutes: 10,
        maxActions: 20,
        maxCostCents: 10,
        intervalMinutes: 0,
        requireCleanup: true,
        notificationEvents: [],
      });
      assert.equal(created.status, 201);
      const acceptanceAgent = await created.json();
      assert.equal(acceptanceAgent.model, undefined);
      const defaultPreflight = await (
        await api(`/agents/${acceptanceAgent.id}/preflight`, {
          paymentMethod: "customer_key",
        })
      ).json();
      assert.equal(defaultPreflight.ready, true);
      assert.equal(defaultPreflight.model, "gpt-6.2-sol");
      const edited = await api(
        `/agents/${acceptanceAgent.id}`,
        { ...acceptanceAgent, model: "gpt-6-luna" },
        "PUT",
      );
      assert.equal(edited.status, 200);
      const cheapAgent = await edited.json();
      for (const field of [
        "projectId",
        "mode",
        "maxMinutes",
        "maxActions",
        "maxCostCents",
        "intervalMinutes",
        "requireCleanup",
      ])
        assert.equal(cheapAgent[field], acceptanceAgent[field]);
      assert.deepEqual(cheapAgent.notificationEvents, []);
      const cheapPreflight = await (
        await api(`/agents/${cheapAgent.id}/preflight`, {
          paymentMethod: "customer_key",
        })
      ).json();
      assert.equal(cheapPreflight.ready, true);
      assert.equal(cheapPreflight.model, "gpt-6-luna");
      const inferenceCalls = requests.length;
      const admitted = await api(`/agents/${cheapAgent.id}/runs`, {
        paymentMethod: "customer_key",
      });
      assert.equal(admitted.status, 201);
      const cheapRun = await admitted.json();
      assert.equal(cheapRun.model, "gpt-6-luna");
      assert.equal(cheapRun.snapshot.agent.maxCostCents, 10);
      assert.equal(cheapRun.snapshot.agent.maxMinutes, 10);
      assert.equal(
        requests.length,
        inferenceCalls,
        "Model checks and admission must not start inference.",
      );
      const releaseModelTransition = {
        passed: true,
        defaultModel: defaultPreflight.model,
        acceptanceModel: cheapRun.model,
        maxCostCents: 10,
        maxMinutes: 10,
        additionalInferenceCalls: 0,
      };
      await mkdir("test-results/model-selection", { recursive: true });
      await writeFile(
        "test-results/model-selection/acceptance.json",
        JSON.stringify(
          {
            command: "node --test test/model-selection.test.ts",
            passed: true,
            models: rows,
            releaseModelTransition,
            requests,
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
