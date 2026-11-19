// Saved billing fixtures retain their original model and rates after default changes.
import { modelPrice } from "../src/models.ts";
const MODEL = "gpt-6-luna";
const MODEL_PRICE = modelPrice(MODEL);
import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { database, PostgresStore } from "../src/postgres.ts";
import { migrate } from "../scripts/migrate.ts";
import { dispatch } from "../src/dispatch.ts";
import { AgentsAPI } from "../src/provider.ts";
import type { WorkerHost } from "../src/worker-host.ts";

test(
  "stopped prepaid runs reconcile delayed final usage and refund once",
  {
    skip: !process.env.LUX_TEST_DATABASE_URL,
  },
  async () => {
    const url = process.env.LUX_TEST_DATABASE_URL!;
    assert.match(new URL(url).pathname, /^\/lux_test_[a-z0-9_]+$/);
    process.env.DATABASE_URL = url;
    process.env.METRONOME_API_TOKEN = "local-test";
    const pool = database();
    await migrate(pool);
    const owners: string[] = [];
    const originalFetch = globalThis.fetch;
    const reads: string[] = [];
    const delivered: string[] = [];
    let response: "missing" | "unavailable" | "wrong-id" | "final" = "missing";
    const usage = {
      input_tokens: 1000,
      input_tokens_details: { cached_tokens: 200 },
      output_tokens: 100,
      output_tokens_details: { reasoning_tokens: 20 },
      total_tokens: 1100,
    };
    let sessionId = "";
    class Provider extends AgentsAPI {
      async retrieve(id: string) {
        reads.push(id);
        if (id !== sessionId || response === "unavailable")
          throw new Error("Provider usage is temporarily unavailable");
        return {
          id: response === "wrong-id" ? "another-session" : id,
          status: "idle",
          usage: response === "missing" ? null : usage,
        } as Awaited<ReturnType<AgentsAPI["retrieve"]>>;
      }
      async cancel(): Promise<void> {
        assert.fail("A closed session must not be cancelled again");
      }
    }
    const host: WorkerHost = {
      list: async () => [],
      get: async () => assert.fail("The worker is already removed"),
      create: async () => assert.fail("Billing cannot create compute"),
      destroy: async () => assert.fail("The worker is already removed"),
    };
    globalThis.fetch = async (input, init) => {
      const request = new Request(input, init);
      assert.equal(request.url, "https://api.metronome.com/v1/ingest");
      const events = await request.json();
      delivered.push(
        ...events.map(
          (event: { transaction_id: string }) => event.transaction_id,
        ),
      );
      return Response.json({});
    };
    async function seed(open = false) {
      const owner = `clerk:settlement_${randomUUID()}`;
      owners.push(owner);
      const store = new PostgresStore(owner);
      const runId = randomUUID();
      const id = `session_${randomUUID()}`;
      const run = {
        id: runId,
        agentId: randomUUID(),
        state: "stopped",
        phase: "explore",
        model: MODEL,
        actions: 1,
        sessionId: id,
        explorerSessionId: id,
        sessionCreating: false,
        verifierSessionIds: [],
        billing: {
          mode: "prepaid",
          markupPercent: 30,
          budgetIncludesMarkup: true,
          modelPrice: MODEL_PRICE,
        },
        snapshot: {
          agent: { mode: "coverage", maxCostCents: 20 },
          project: {},
        },
        createdAt: new Date().toISOString(),
        completedAt: new Date().toISOString(),
      };
      await store.query(
        "INSERT INTO lux_records(owner,kind,id,data) VALUES($1,'run',$2,$3)",
        [owner, runId, run],
      );
      await store.query(
        "INSERT INTO lux_prepaid_accounts(owner,metronome_customer_id,available_usd_micros) VALUES($1,$2,800000)",
        [owner, randomUUID()],
      );
      await store.query(
        "INSERT INTO lux_prepaid_reservations(owner,run_id,reserved_usd_micros) VALUES($1,$2,200000)",
        [owner, runId],
      );
      await store.query(
        "INSERT INTO lux_sessions(owner,run_id,session_id,closed,attempt_id,phase) VALUES($1,$2,$3,$4,$5,'explore')",
        [owner, runId, id, !open, randomUUID()],
      );
      await store.query(
        "INSERT INTO lux_model_usage(owner,run_id,session_id,turn_id,phase,model,state,updated_at) VALUES($1,$2,$3,'__session__','explore',$4,'unknown',now()-interval '1 day')",
        [owner, runId, id, MODEL],
      );
      return { store, runId, id };
    }
    const provider = new Provider("not-a-real-key");
    const snapshots: object[] = [];
    try {
      const target = await seed();
      sessionId = target.id;
      const other = await seed(true);
      const snapshot = async () =>
        (
          await target.store.query(
            "SELECT p.available_usd_micros,r.charged_usd_micros,r.metering_unknown,r.settled_at FROM lux_prepaid_accounts p JOIN lux_prepaid_reservations r USING(owner) WHERE p.owner=$1 AND r.run_id=$2",
            [target.store.owner, target.runId],
          )
        ).rows[0];
      for (const state of ["missing", "unavailable", "wrong-id"] as const) {
        response = state;
        await dispatch(host, provider, false);
        const current = await snapshot();
        assert.equal(current.available_usd_micros, "800000");
        assert.equal(current.charged_usd_micros, null);
        snapshots.push({ state, ...current });
      }
      // A final session total must cover an earlier turn with unavailable usage.
      await target.store.query(
        "INSERT INTO lux_model_usage(owner,run_id,session_id,turn_id,phase,model,state) VALUES($1,$2,$3,'unfinished-turn','explore',$4,'unknown')",
        [target.store.owner, target.runId, target.id, MODEL],
      );
      response = "final";
      await dispatch(host, provider, false);
      const settled = await snapshot();
      assert.equal(settled.charged_usd_micros, "172");
      assert.equal(settled.available_usd_micros, "999828");
      assert.equal(settled.metering_unknown, false);
      assert(settled.settled_at);
      const readCount = reads.length;
      await dispatch(host, provider, false);
      assert.deepEqual(await snapshot(), settled);
      assert.equal(reads.length, readCount);
      assert.equal(new Set(delivered).size, 1);
      assert.equal(delivered.length, 1);
      assert(!reads.includes(other.id));
      assert.equal(
        (
          await other.store.query(
            "SELECT available_usd_micros FROM lux_prepaid_accounts WHERE owner=$1",
            [other.store.owner],
          )
        ).rows[0].available_usd_micros,
        "800000",
      );
      snapshots.push({ state: "settled-once", ...settled });

      // Older unavailable sessions must not keep a later customer's reserve held.
      for (let index = 0; index < 6; index++) await seed();
      const later = await seed();
      sessionId = later.id;
      await dispatch(host, provider, false);
      await dispatch(host, provider, false);
      assert.equal(
        (
          await later.store.query(
            "SELECT charged_usd_micros FROM lux_prepaid_reservations WHERE owner=$1 AND run_id=$2",
            [later.store.owner, later.runId],
          )
        ).rows[0].charged_usd_micros,
        "172",
      );
      await mkdir("test-results/prepaid-settlement", { recursive: true });
      await writeFile(
        "test-results/prepaid-settlement/receipt.json",
        JSON.stringify(
          {
            snapshots,
            providerReads: reads.length,
            duplicateCharges: 0,
            openSessionUntouched: true,
            laterRunSettled: true,
          },
          null,
          2,
        ),
      );
    } finally {
      globalThis.fetch = originalFetch;
      for (const table of [
        "lux_metronome_usage_events",
        "lux_model_usage",
        "lux_prepaid_reservations",
        "lux_sessions",
        "lux_prepaid_accounts",
        "lux_records",
      ])
        await pool.query(`DELETE FROM ${table} WHERE owner=ANY($1)`, [owners]);
      await pool.end();
    }
  },
);
