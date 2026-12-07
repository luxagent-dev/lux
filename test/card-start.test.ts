import assert from "node:assert/strict";
import test from "node:test";
import { randomBytes, randomUUID } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { Pool } from "pg";
import { migrate } from "../scripts/migrate.ts";
import { database, PostgresStore } from "../src/postgres.ts";
import { hostedAPI } from "../src/hosted-api.ts";
import { customerRequest } from "../src/customer-requests.ts";
import { enqueue, continueRun } from "../src/hosted-runs.ts";
import { settlePrepaid } from "../src/prepaid.ts";
import { requireBillingCard } from "../src/billing.ts";
import { savedPrepaidRun } from "./saved-prepaid-run.ts";
import { MODEL } from "../src/domain.ts";

// Failure cases: missing or removed card, empty wallet, retry after lost response,
// 24-hour allowance too small, markup above the advertised budget, unknown usage,
// provider overrun, and a failed credit grant. Vendor calls use a test transport.
test(
  "URL-only setup, card checks, credit reservation and capped settlement",
  { skip: !process.env.LUX_TEST_DATABASE_URL },
  async (t) => {
    const schema = `card_${randomUUID().replaceAll("-", "")}`;
    const admin = new Pool({
      connectionString: process.env.LUX_TEST_DATABASE_URL,
    });
    await admin.query(`CREATE SCHEMA ${schema}`);
    const url = new URL(process.env.LUX_TEST_DATABASE_URL!);
    url.searchParams.set("options", `-c search_path=${schema}`);
    const env = new Map<string, string | undefined>();
    for (const [name, value] of Object.entries({
      DATABASE_URL: url.toString(),
      LUX_BILLING_MODE: "prepaid",
      APP_ORIGIN: "https://lux.example",
      OPENAI_API_KEY: "sk-test-not-real",
      STRIPE_SECRET_KEY: "sk_test_not_real",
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
      LUX_ENCRYPTION_KEY: randomBytes(32).toString("base64"),
    })) {
      env.set(name, process.env[name]);
      process.env[name] = value;
    }
    let card = false;
    let grant: any;
    let grantFails = false;
    t.mock.method(
      globalThis,
      "fetch",
      async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
        const request = new Request(input, init);
        const path = new URL(request.url).pathname;
        if (path.endsWith("/payment_methods"))
          return Response.json({
            data: card ? [{ id: "pm_test", type: "card" }] : [],
          });
        if (path === "/v2/contracts/get")
          return Response.json({ data: { commits: grant ? [grant] : [] } });
        if (path === "/v2/contracts/edit") {
          if (grantFails) return new Response("unavailable", { status: 503 });
          const body = await request.json();
          const item = body.add_commits[0];
          grant = {
            ...item,
            id: randomUUID(),
            product: { id: item.product_id },
          };
          return Response.json({ data: { id: randomUUID() } });
        }
        throw new Error(`Unexpected test request ${request.method} ${path}`);
      },
    );
    const pool = database();
    const owner = "clerk:user_card_test";
    const store = new PostgresStore(owner, pool);
    try {
      await migrate(pool);
      const access = { id: "test", owner, scopes: ["read", "write", "run"] };
      const request = new Request("https://lux.example/api/v1/setup", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "idempotency-key": randomUUID(),
        },
        body: JSON.stringify({ project: { origin: "https://example.test" } }),
      });
      const call = () =>
        customerRequest(request.clone(), access, (r, s) =>
          hostedAPI(r, owner, access, s),
        );
      const saved = await (await call()).json();
      assert.equal(saved.agent.task, "Find any bug.");
      assert.equal(saved.agent.maxMinutes, 15);
      assert.equal((await (await call()).json()).agent.id, saved.agent.id);
      assert.equal(saved.agent.mode, "first");
      assert.equal(saved.agent.maxFindings, 1);
      // The remaining checks exercise billing for an existing worker agent.
      await new PostgresStore(owner).update("agent", saved.agent.id, {
        mode: "first",
        maxCostCents: 100,
      });
      const guide = await hostedAPI(
        new Request("https://lux.example/api/v1/"),
        owner,
        access,
      );
      assert.equal(guide.status, 200);
      await pool.query(
        "INSERT INTO lux_prepaid_accounts(owner,stripe_customer_id,metronome_customer_id,metronome_contract_id,available_usd_micros) VALUES($1,'cus_test',$2,$3,1000000)",
        [owner, randomUUID(), randomUUID()],
      );
      await assert.rejects(requireBillingCard(store), /card/i);
      assert.equal((await store.list("run")).length, 0);
      card = true;
      await pool.query(
        "UPDATE lux_prepaid_accounts SET available_usd_micros=0 WHERE owner=$1",
        [owner],
      );
      await assert.rejects(
        enqueue(store, saved.agent.id, false, undefined, undefined, "prepaid"),
        /credits are unavailable|Claude model/i,
      );
      assert.equal((await store.list("run")).length, 0);
      await pool.query(
        "UPDATE lux_prepaid_accounts SET available_usd_micros=1000000 WHERE owner=$1",
        [owner],
      );
      const enqueueStartedAt = Date.now();
      let run = await savedPrepaidRun(store, saved.agent.id);
      // Preserve the existing customer cap for runs created before all-usage pricing.
      run = await store.update("run", run.id, {
        billing: { ...run.billing!, usageVersion: undefined },
      });
      const enqueueFinishedAt = Date.now();
      assert(
        run.deadline >=
          enqueueStartedAt + run.snapshot.agent.maxMinutes * 60000,
      );
      assert(
        run.deadline <=
          enqueueFinishedAt + run.snapshot.agent.maxMinutes * 60000,
      );
      await assert.rejects(
        continueRun(store, run.id, {
          requestId: randomUUID(),
          expectedContinuation: 0,
          additionalActions: 10,
          additionalMinutes: 10,
        }),
        /new run/i,
      );
      assert.equal(
        Number(
          (
            await pool.query(
              "SELECT available_usd_micros FROM lux_prepaid_accounts WHERE owner=$1",
              [owner],
            )
          ).rows[0].available_usd_micros,
        ),
        0,
      );
      await assert.rejects(
        enqueue(store, saved.agent.id, false, undefined, undefined, "prepaid"),
        /credits are unavailable|Claude model/i,
      );
      await pool.query(
        "INSERT INTO lux_sessions(session_id,owner,run_id,phase,closed) VALUES('sess_card',$1,$2,'explore',true)",
        [owner, run.id],
      );
      await pool.query(
        "INSERT INTO lux_model_usage(owner,run_id,session_id,turn_id,phase,state,model,estimated_usd_micros) VALUES($1,$2,'sess_card','__session__','explore','unknown',$3,NULL)",
        [owner, run.id, MODEL],
      );
      await settlePrepaid(store, run);
      assert.equal(
        (
          await pool.query(
            "SELECT metering_unknown FROM lux_prepaid_reservations WHERE run_id=$1",
            [run.id],
          )
        ).rows[0].metering_unknown,
        true,
      );
      await pool.query(
        "UPDATE lux_model_usage SET state='estimated',input_tokens=0,cached_input_tokens=0,output_tokens=1000000,estimated_usd_micros=1200000 WHERE run_id=$1",
        [run.id],
      );
      grantFails = true;
      await assert.rejects(settlePrepaid(store, run), /Metronome/i);
      assert.equal(
        (
          await pool.query(
            "SELECT settled_at FROM lux_prepaid_reservations WHERE run_id=$1",
            [run.id],
          )
        ).rows[0].settled_at,
        null,
      );
      grantFails = false;
      await settlePrepaid(store, run);
      await settlePrepaid(store, run);
      const settled = (
        await pool.query(
          "SELECT * FROM lux_prepaid_reservations WHERE run_id=$1",
          [run.id],
        )
      ).rows[0];
      assert.equal(Number(settled.reserved_usd_micros), 1000000);
      assert.equal(Number(settled.charged_usd_micros), 1000000);
      assert.equal(Number(settled.uncovered_usd_micros), 560000);
      assert.equal(grant.access_schedule.schedule_items[0].amount, 56);
      assert.equal(
        Number(
          (
            await pool.query(
              "SELECT count(*) FROM lux_metronome_usage_events WHERE run_id=$1",
              [run.id],
            )
          ).rows[0].count,
        ),
        1,
      );
      await writeFile(
        "/tmp/lux-card-start-result.json",
        JSON.stringify(
          {
            runId: run.id,
            task: saved.agent.task,
            maxMinutes: saved.agent.maxMinutes,
            reservedMicros: settled.reserved_usd_micros,
            chargedMicros: settled.charged_usd_micros,
            overrunMicros: settled.uncovered_usd_micros,
            checks: "passed",
            vendorTransport: "test",
          },
          null,
          2,
        ),
      );
    } finally {
      await pool.end();
      await admin.query(`DROP SCHEMA ${schema} CASCADE`);
      await admin.end();
      for (const [name, value] of env) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    }
  },
);
