// Failures: one slow run in a group of five keeps the other runs waiting until
// it ends; more than five are checked at once; a run is checked twice, or not
// at all; a failed check stops the others; checks start after the time is up;
// it returns while a check is still at work.
import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { agentSchema, projectSchema } from "../src/domain.ts";
import { PostgresStore } from "../src/postgres.ts";
import { AgentsAPI } from "../src/provider.ts";
import { Runner } from "../src/runner.ts";
import { seal } from "../src/secrets.ts";
import { dispatchVanilla } from "../src/vanilla.ts";
import { pageFixture } from "./page-fixture.ts";

test("a slow hosted run does not hold up the others", async (t) => {
  const f = await pageFixture();
  t.mock.method(console, "error", () => {});
  const asked: string[] = [];
  const looked: string[] = [];
  let open = 0,
    most = 0,
    slow = "",
    fail = "",
    release = () => {},
    beforeRelease = 0;
  class Provider extends AgentsAPI {
    override async createVanilla(
      ...args: Parameters<AgentsAPI["createVanilla"]>
    ) {
      const run = args[1];
      asked.push(run);
      most = Math.max(most, ++open);
      try {
        if (run === slow) {
          await Promise.race([
            new Promise<void>((done) => (release = done)),
            new Promise((done) => setTimeout(done, 3000)),
          ]);
          beforeRelease = asked.length;
        } else await new Promise((done) => setTimeout(done, 30));
        if (run === fail) throw new Error("The provider is down.");
        return {
          id: `session-${run}`,
          status: "running",
          usage: null,
        } as unknown as Awaited<ReturnType<AgentsAPI["createVanilla"]>>;
      } finally {
        open--;
        if (asked.length === 12) release();
      }
    }
    override async retrieve(id: string) {
      looked.push(id);
      return { id, status: "running", usage: null } as unknown as Awaited<
        ReturnType<AgentsAPI["retrieve"]>
      >;
    }
  }
  const api = new Provider("sk-test-never-real");
  const start = async () => {
    const store = new PostgresStore(`clerk:slots_${randomUUID()}`);
    await store.query(
      "INSERT INTO lux_openai_keys(owner,value,validated) VALUES($1,$2,true)",
      [store.owner, seal("sk-test-never-real", `${store.owner}:openai`)],
    );
    const project = await store.insert(
      "project",
      projectSchema.parse({ origin: "https://example.com" }),
    );
    const agent = await store.insert(
      "agent",
      agentSchema.parse({ projectId: project.id, mode: "vanilla" }),
    );
    return (await new Runner(store).startRun(agent.id)).id;
  };
  const states = async () =>
    (
      await f.pool.query(
        "SELECT id::text AS id,data->>'state' AS state FROM lux_records WHERE kind='run'",
      )
    ).rows;
  try {
    const runs: string[] = [];
    for (let n = 0; n < 12; n++) runs.push(await start());
    slow = runs[0]!;
    fail = runs[3]!;
    await dispatchVanilla(3, true, api);
    assert.equal(open, 0);
    assert.equal(beforeRelease, 12, "The other runs waited for the slow one.");
    assert.equal(most, 3);
    assert.deepEqual(asked.toSorted(), runs.toSorted());
    for (const { id, state } of await states())
      if (id !== fail) assert.equal(state, "running");

    // The next dispatch looks at each run once.
    looked.length = 0;
    await dispatchVanilla(3, true, api);
    assert.equal(looked.length, new Set(looked).size);
    assert.equal(looked.length, 11);

    // Nothing starts once the time is up.
    asked.length = 0;
    const late = await start();
    await dispatchVanilla(3, true, api, Date.now() - 1);
    assert.equal(asked.length, 0);
    await dispatchVanilla(3, true, api);
    assert(asked.includes(late));
  } finally {
    await f.close();
  }
});
