// Failures: the account waits while the provider raises a paused run's budget; two
// checks at once raise it twice; a run that was stopped meanwhile starts again, or
// loses the reason why it stopped; a
// lost answer loses the request; a refused budget or a lost session keeps the run
// waiting; the run continues without its remaining time.
import test from "node:test";
import assert from "node:assert/strict";
import { accountFree } from "./account-free.ts";
import { pageFixture } from "./page-fixture.ts";
import { agentSchema, projectSchema } from "../src/domain.ts";
import type { Run } from "../src/domain.ts";
import { APIError } from "openai";
import { AgentsAPI } from "../src/provider.ts";
import { Runner } from "../src/runner.ts";
import { seal } from "../src/secrets.ts";
import { reconcileVanillaRun } from "../src/vanilla.ts";

test("a paused run's budget is raised while the account stays free", async (t) => {
  const f = await pageFixture();
  t.mock.method(console, "error", () => {});
  const free: boolean[] = [];
  let raised = 0,
    failure: Error | undefined,
    meanwhile = async () => {};
  class Provider extends AgentsAPI {
    override get supportsBudgetResume() {
      return true;
    }
    override async setBudget() {
      raised++;
      free.push(await accountFree(f.pool, f.workspace));
      await meanwhile();
      if (failure) throw failure;
      return {} as Awaited<ReturnType<AgentsAPI["setBudget"]>>;
    }
  }
  const api = new Provider("sk-test-never-real");
  const refusal = (status: number) =>
    APIError.generate(
      status,
      { error: { message: "No" } },
      "No",
      new Headers(),
    );
  let agents = 0;
  const paused = async () => {
    const project = await f.store.insert(
      "project",
      projectSchema.parse({ origin: `https://shop-${++agents}.example.com` }),
    );
    const agent = await f.store.insert(
      "agent",
      agentSchema.parse({
        projectId: project.id,
        mode: "vanilla",
        execution: "openai_hosted",
        maxCostCents: 100,
      }),
    );
    const { id } = await new Runner(f.store).startRun(agent.id);
    await f.store.update("run", id, {
      execution: "openai_hosted",
      state: "paused",
      sessionId: `session-${id}`,
      remainingMs: 10 * 60000,
      budgetCents: 200,
      budgetPause: {
        at: new Date().toISOString(),
        maxCostCents: 100,
        expiresAt: new Date(Date.now() + 3600000).toISOString(),
      },
      budgetResume: {
        requestId: "00000000-0000-4000-8000-000000000001",
        requestedAt: new Date().toISOString(),
      },
    });
    raised = free.length = 0;
    return id;
  };
  const check = (id: string) => reconcileVanillaRun(f.store, id, api);
  const read = (id: string): Promise<Run> => f.store.get("run", id);
  try {
    await f.pool.query(
      "INSERT INTO lux_openai_keys(owner,value,validated) VALUES($1,$2,true)",
      [f.workspace, seal("sk-test-never-real", `${f.workspace}:openai`)],
    );
    const both = await paused();
    await Promise.all([check(both), check(both)]);
    assert.equal(raised, 1, "Two checks raise the budget once.");
    assert.deepEqual(free, [true], "The account waited for the provider.");
    const running = await read(both);
    assert.equal(running.state, "running");
    assert.equal(running.budgetResume, undefined);
    assert.equal(running.budgetPause, undefined);
    assert(running.deadline > Date.now() + 9 * 60000);
    assert(running.deadline <= Date.now() + 10 * 60000);

    // Someone stops the run while the provider answers.
    const stopped = await paused();
    meanwhile = async () =>
      void (await f.store.update("run", stopped, {
        state: "stopping",
        stopReason: "Stopped by user",
      }));
    await check(stopped);
    assert.equal(raised, 1);
    const kept = await read(stopped);
    assert.equal(kept.state, "stopping");
    assert.equal(kept.stopReason, "Stopped by user");
    assert(kept.budgetPause);
    assert(
      !(await f.store.forRun("event", stopped)).some(({ message }) =>
        message.startsWith("Continued"),
      ),
    );
    meanwhile = async () => {};

    // A lost answer is asked for again.
    const lost = await paused();
    failure = refusal(503);
    await assert.rejects(check(lost));
    assert.equal((await read(lost)).state, "paused");
    assert((await read(lost)).budgetResume);
    failure = undefined;
    await check(lost);
    assert.equal((await read(lost)).state, "running");

    for (const [status, state, error] of [
      [400, "paused", /did not accept this budget/],
      [403, "paused", /access was rejected/],
      [404, "stopping", /no longer available/],
    ] as const) {
      const id = await paused();
      failure = refusal(status);
      await check(id);
      const run = await read(id);
      assert.equal(run.state, state);
      assert.equal(run.budgetResume, undefined);
      assert.match(run.error!, error);
    }
  } finally {
    await f.close();
  }
});
