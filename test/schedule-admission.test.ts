import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { enterpriseFixture } from "./enterprise-fixture.ts";
import { enqueueScheduled } from "../src/hosted-runs.ts";
import { PostgresStore } from "../src/postgres.ts";
import { seal } from "../src/secrets.ts";

test(
  "only admitted starts appear in run outcomes",
  { skip: !process.env.LUX_TEST_DATABASE_URL, timeout: 60000 },
  async (t) => {
    const app = await enterpriseFixture("schedule_admission");
    t.after(app.close);
    Object.assign(process.env, {
      CLERK_SECRET_KEY: "synthetic",
      CLERK_WEBHOOK_SIGNING_SECRET: "synthetic",
      NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY: "synthetic",
      LUX_HOSTED_ANTHROPIC_API_KEY: "sk-ant-offline-test",
    });
    const checks: string[] = [];
    t.mock.method(globalThis, "fetch", (async (input, init) => {
      const request = new Request(input, init);
      checks.push(
        request.headers.get("x-api-key") ??
          request.headers.get("authorization")?.replace("Bearer ", "") ??
          request.url,
      );
      return Response.json(
        new URL(request.url).pathname === "/v1/sessions"
          ? { data: [], has_more: false }
          : { id: "m" },
      );
    }) as typeof fetch);

    for (const method of ["prepaid", "customer_key"] as const) {
      const user = `user_${randomUUID().replaceAll("-", "")}`;
      const owner = `clerk:${user}`;
      const store = new PostgresStore(owner);
      const made = await app.call(user, "/setup", "POST", {
        project: { name: "Shop", origin: "https://shop.example.test" },
        agent: {
          name: "Review",
          task: "Check the shop",
          model: "claude-sonnet-5-5",
          intervalMinutes: 60,
          maxCostCents: 250,
          schedulePaymentMethod: method,
        },
      });
      assert.equal(made.status, 201, JSON.stringify(made.data));
      const id = made.data.agent.id;
      const due = async () => {
        await store.update("agent", id, { nextRunAt: Date.now() - 1000 });
        await enqueueScheduled(store, id);
      };
      const outcomes = async () =>
        (
          await store.query(
            "SELECT run_id,state,price_version FROM lux_outcome_runs WHERE owner=$1",
            [owner],
          )
        ).rows;
      const holds = async () =>
        (
          await store.query(
            "SELECT run_id FROM lux_prepaid_reservations WHERE owner=$1",
            [owner],
          )
        ).rows;
      checks.length = 0;
      if (method === "prepaid") {
        await store.query(
          "INSERT INTO lux_prepaid_accounts(owner,stripe_customer_id,metronome_customer_id,metronome_contract_id,available_usd_micros) VALUES($1,$2,$3,$4,2490000)",
          [owner, `cus_${randomUUID()}`, randomUUID(), randomUUID()],
        );
        await due();
        assert.equal(
          (await store.get("agent", id)).lastScheduleSkipReason,
          "Not enough Lux credits.",
        );
        assert.deepEqual(checks, []);
        const refused = await app.call(user, `/agents/${id}/runs`, "POST", {
          paymentMethod: method,
        });
        assert.equal(refused.status, 402);
        assert.deepEqual(checks, []);
        assert.deepEqual(await outcomes(), []);
        assert.deepEqual(await holds(), []);
        assert.equal(
          (await store.query("SELECT FROM lux_usage WHERE owner=$1", [owner]))
            .rowCount,
          0,
        );
        await store.query(
          "UPDATE lux_prepaid_accounts SET available_usd_micros=2500000 WHERE owner=$1",
          [owner],
        );
      } else {
        await store.query(
          "INSERT INTO lux_provider_keys(owner,provider,value,validated) VALUES($1,'anthropic',$2,true)",
          [owner, seal("sk-ant-own-test", `${owner}:anthropic`)],
        );
      }
      await due();
      assert.ok(checks.length > 0);
      assert.deepEqual(
        [...new Set(checks)],
        [method === "prepaid" ? "sk-ant-offline-test" : "sk-ant-own-test"],
      );
      const runs = await store.list("run");
      assert.equal(runs.length, 1);
      const [run] = runs;
      assert.ok(run?.billing);
      assert.equal(run.billing.mode, method);
      assert.deepEqual(
        (
          await store.query(
            "SELECT run_id,reserved_cents FROM lux_reservations WHERE owner=$1",
            [owner],
          )
        ).rows,
        [{ run_id: run.id, reserved_cents: 250 }],
      );
      assert.deepEqual(
        await holds(),
        method === "prepaid" ? [{ run_id: run.id }] : [],
      );
      await store.update("run", run.id, {
        state: "completed",
        completedAt: new Date().toISOString(),
      });
      assert.deepEqual(await outcomes(), [
        {
          run_id: run.id,
          state: "completed",
          price_version: run.billing.modelPrice.version,
        },
      ]);
    }
  },
);
