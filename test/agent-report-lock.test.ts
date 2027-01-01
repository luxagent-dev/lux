// Failures: the account waits while the provider passes on a message to the agent;
// two checks at once ask twice; a run that someone paused or stopped meanwhile
// keeps working, or starts again; a refused or lost message counts as sent; an
// agent that was asked to keep testing ends its run.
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

test("an agent is asked to go on or report while the account stays free", async (t) => {
  const f = await pageFixture();
  for (const method of ["warn", "error"] as const)
    t.mock.method(console, method, () => {});
  const free: boolean[] = [];
  const sent: string[] = [];
  let working = true,
    interrupted = 0,
    failure: Error | undefined,
    meanwhile = async () => {};
  type Answer<K extends "retrieve" | "latestTurn" | "message"> = Awaited<
    ReturnType<AgentsAPI[K]>
  >;
  const usage = {
    input_tokens: 1000,
    input_tokens_details: { cached_tokens: 0 },
    output_tokens: 10,
    output_tokens_details: { reasoning_tokens: 0 },
    total_tokens: 1010,
  };
  class Provider extends AgentsAPI {
    override get supportsBudgetResume() {
      return true;
    }
    override async retrieve(id: string) {
      return {
        id,
        status: working ? "in_progress" : "idle",
        usage,
        budgetCents: 100,
        required_actions: [],
      } as unknown as Answer<"retrieve">;
    }
    override async latestTurn() {
      return {
        id: "turn-1",
        status: working ? "in_progress" : "completed",
        created_at: 1,
        finalAnswer: working
          ? undefined
          : JSON.stringify({
              findings: [],
              blockers: [],
              coverage: { tested: ["Cart"], notTested: ["Checkout"] },
            }),
        usage,
      } as unknown as Answer<"latestTurn">;
    }
    override async setBudget() {
      return {} as unknown as Awaited<ReturnType<AgentsAPI["setBudget"]>>;
    }
    private async pass(message: string) {
      free.push(await accountFree(f.pool, f.workspace));
      await meanwhile();
      if (failure) throw failure;
      sent.push(message);
    }
    override redirect(_id: string, message: string) {
      return this.pass(message);
    }
    override async message(_id: string, message: string) {
      await this.pass(message);
      return {} as unknown as Answer<"message">;
    }
    // A run whose agent can't be asked ends with what it has.
    override async listArtifacts() {
      return { data: [], has_more: false };
    }
    override async delete() {}
    override async cancel() {
      interrupted++;
      return {} as unknown as Awaited<ReturnType<AgentsAPI["cancel"]>>;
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
  const start = async (minutesLeft: number) => {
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
        maxMinutes: 30,
      }),
    );
    const { id } = await new Runner(f.store).startRun(agent.id);
    await f.store.update("run", id, {
      execution: "openai_hosted",
      state: "running",
      sessionId: `session-${id}`,
      sessionAttempt: id,
      deadline: Date.now() + minutesLeft * 60000,
    });
    await f.pool.query(
      "INSERT INTO lux_sessions(session_id,run_id,owner,closed) VALUES($1,$2,$3,false)",
      [`session-${id}`, id, f.workspace],
    );
    sent.length = free.length = interrupted = 0;
    failure = undefined;
    meanwhile = async () => {};
    return id;
  };
  const check = (id: string) => reconcileVanillaRun(f.store, id, api);
  const read = (id: string): Promise<Run> => f.store.get("run", id);
  try {
    await f.pool.query(
      "INSERT INTO lux_openai_keys(owner,value,validated) VALUES($1,$2,true)",
      [f.workspace, seal("sk-test-never-real", `${f.workspace}:openai`)],
    );
    for (const { atWork, minutes, ask, state, refused } of [
      {
        // Almost out of time, so the agent has to report now.
        atWork: true,
        minutes: 1,
        ask: /final report JSON/,
        state: (run: Run) => run.reportRequest?.state,
        refused: "failed",
      },
      {
        // It ended early with time left, so it has to go on.
        atWork: false,
        minutes: 25,
        ask: /Keep testing/,
        state: (run: Run) => run.keepTesting?.state,
        refused: "refused",
      },
    ]) {
      working = atWork;
      const both = await start(minutes);
      await Promise.all([check(both), check(both)]);
      assert.equal(sent.length, 1, "Two checks ask once.");
      assert.match(sent[0]!, ask);
      assert.deepEqual(free, [true], "The account waited for the provider.");
      assert.equal(state(await read(both)), "sent");
      assert.equal((await read(both)).state, "running");
      assert.equal(interrupted, 0);

      // Someone pauses or stops the run while the message is on its way. The
      // message woke the agent, so it is interrupted again.
      for (const change of ["paused", "stopping"] as const) {
        const id = await start(minutes);
        meanwhile = async () =>
          void (await f.store.update("run", id, { state: change }));
        await check(id);
        assert.equal((await read(id)).state, change);
        assert.equal(state(await read(id)), "sent");
        assert.equal(interrupted, 1);
      }

      // A lost message is sent again.
      const lost = await start(minutes);
      failure = refusal(503);
      await assert.rejects(check(lost));
      assert.equal(state(await read(lost)), "requested");
      failure = undefined;
      await check(lost);
      assert.equal(state(await read(lost)), "sent");
      assert.equal(sent.length, 1);

      const no = await start(minutes);
      failure = refusal(400);
      await check(no);
      assert.equal(state(await read(no)), refused);
      assert.deepEqual(sent, []);
    }
  } finally {
    await f.close();
  }
});
