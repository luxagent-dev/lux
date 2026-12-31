// Failures: one slow provider answer about a run's final use holds up the
// refunds of every other customer; a run is refunded twice; two runs of one
// customer change its balance at the same time; one failure stops the others.
import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { dispatch } from "../src/dispatch.ts";
import { modelPrice } from "../src/models.ts";
import { AgentsAPI } from "../src/provider.ts";
import type { WorkerHost } from "../src/worker-host.ts";
import { pageFixture, person } from "./page-fixture.ts";
import { workTogether } from "./work-together.ts";

const MODEL = "gpt-6-luna";
test("finished runs of several customers are refunded together", async (t) => {
  const f = await pageFixture();
  t.mock.method(console, "error", () => {});
  t.mock.method(console, "warn", () => {});
  t.mock.method(globalThis, "fetch", async () => Response.json({}));
  process.env.METRONOME_API_TOKEN = "local-test";
  const answers = workTogether();
  let down = "";
  const reads: string[] = [];
  class Provider extends AgentsAPI {
    override async retrieve(id: string) {
      reads.push(id);
      await answers.work();
      if (id === down) throw new Error("The provider is down.");
      return {
        id,
        status: "idle",
        usage: {
          input_tokens: 1000,
          input_tokens_details: { cached_tokens: 200 },
          output_tokens: 100,
          output_tokens_details: { reasoning_tokens: 20 },
          total_tokens: 1100,
        },
      } as Awaited<ReturnType<AgentsAPI["retrieve"]>>;
    }
  }
  const never = async () => assert.fail("Billing needs no worker");
  const host: WorkerHost = {
    list: async () => [],
    get: never,
    create: never,
    destroy: never,
  };
  const finish = async (owner: string) => {
    const session = `session_${randomUUID()}`;
    const run = await f.save(
      "run",
      {
        agentId: randomUUID(),
        state: "stopped",
        phase: "explore",
        model: MODEL,
        actions: 1,
        sessionId: session,
        explorerSessionId: session,
        sessionCreating: false,
        verifierSessionIds: [],
        billing: {
          mode: "prepaid",
          markupPercent: 30,
          budgetIncludesMarkup: true,
          modelPrice: modelPrice(MODEL),
        },
        snapshot: {
          agent: { mode: "coverage", maxCostCents: 20 },
          project: {},
        },
        completedAt: new Date().toISOString(),
      },
      owner,
    );
    await f.pool.query(
      `INSERT INTO lux_prepaid_accounts(owner,metronome_customer_id,available_usd_micros) VALUES($1,$2,800000)
       ON CONFLICT(owner) DO NOTHING`,
      [owner, randomUUID()],
    );
    await f.pool.query(
      "INSERT INTO lux_prepaid_reservations(owner,run_id,reserved_usd_micros) VALUES($1,$2,200000)",
      [owner, run],
    );
    await f.pool.query(
      "INSERT INTO lux_sessions(owner,run_id,session_id,closed,attempt_id,phase) VALUES($1,$2,$3,true,$4,'explore')",
      [owner, run, session, randomUUID()],
    );
    await f.pool.query(
      "INSERT INTO lux_model_usage(owner,run_id,session_id,turn_id,phase,model,state,updated_at) VALUES($1,$2,$3,'__session__','explore',$4,'unknown',now()-interval '1 day')",
      [owner, run, session, MODEL],
    );
    return session;
  };
  const balances = async (owners: string[]) =>
    (
      await f.pool.query(
        "SELECT available_usd_micros::int AS n FROM lux_prepaid_accounts WHERE owner=ANY($1) ORDER BY array_position($1,owner)",
        [owners],
      )
    ).rows.map((row) => row.n);
  try {
    const owners = [person(), person(), person()];
    for (const owner of owners) await finish(owner);
    answers.expect(3);
    await dispatch(host, new Provider("not-a-real-key"), false);
    assert.equal(answers.most, 3);
    assert.deepEqual(await balances(owners), [999828, 999828, 999828]);
    await dispatch(host, new Provider("not-a-real-key"), false);
    assert.equal(reads.length, 3);

    // Both runs of one customer count. A failure is tried again next time.
    const more = [person(), person()];
    await finish(more[0]!);
    await finish(more[0]!);
    down = await finish(more[1]!);
    await dispatch(host, new Provider("not-a-real-key"), false);
    assert.deepEqual(await balances(more), [1199656, 800000]);
    down = "";
    await dispatch(host, new Provider("not-a-real-key"), false);
    assert.deepEqual(await balances(more), [1199656, 999828]);
    assert.equal(answers.open, 0);
  } finally {
    delete process.env.METRONOME_API_TOKEN;
    await f.close();
  }
});
