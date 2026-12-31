// Failures: a start reads the agent, its project or the platform limits again,
// most of it while every other account waits for its turn to start; a start
// passes the platform's run or monthly limit; it uses settings other than the
// saved ones; a regression check starts on another target.
import test from "node:test";
import assert from "node:assert/strict";
import { pageFixture, person } from "./page-fixture.ts";
import { queryWaits } from "./query-waits.ts";
import { agentSchema, projectSchema } from "../src/domain.ts";
import { enqueue, missingServices } from "../src/hosted-runs.ts";
import { PostgresStore } from "../src/postgres.ts";
import { seal } from "../src/secrets.ts";

test("a start reads its settings once", { timeout: 60000 }, async (t) => {
  const f = await pageFixture();
  for (const name of missingServices()) process.env[name] = "local-test";
  t.mock.method(
    globalThis,
    "fetch",
    async () =>
      new Promise<Response>((done) =>
        setTimeout(done, 40, Response.json({ id: "model", object: "model" })),
      ),
  );
  const { pool } = f;
  const owner = person();
  const store = new PostgresStore(owner, pool);
  try {
    const neighbor = new PostgresStore(person(), pool);
    for (const account of [store, neighbor])
      await pool.query(
        "INSERT INTO lux_openai_keys(owner,value,validated) VALUES($1,$2,true)",
        [account.owner, seal("sk-test-key", `${account.owner}:openai`)],
      );
    const limit = (runs: number, cents: number | null = null) =>
      pool.query(
        "INSERT INTO lux_platform_limits(owner,concurrent_runs,monthly_cents) VALUES('__platform__',$1,$2) ON CONFLICT(owner) DO UPDATE SET concurrent_runs=$1,monthly_cents=$2",
        [runs, cents],
      );
    await limit(20);
    const create = async (name: string, into = store) => {
      const project = await into.insert(
        "project",
        projectSchema.parse({ name, origin: `https://${name}.example.com` }),
      );
      return {
        project,
        agent: await into.insert(
          "agent",
          agentSchema.parse({
            projectId: project.id,
            name,
            task: `Check ${name}.`,
            maxCostCents: 100,
          }),
        ),
      };
    };
    const spent = async () =>
      Number(
        (
          await pool.query(
            "SELECT coalesce(sum(cents),0) AS cents FROM lux_usage WHERE owner='__platform__'",
          )
        ).rows[0].cents,
      );
    const { project, agent } = await create("cart");
    const { statements } = await queryWaits(
      t,
      () => enqueue(store, agent.id),
      1,
    );
    const reads = (rows: string[], text: string) =>
      rows.filter((row) => row.startsWith(text)).length;
    const locked = statements.slice(
      statements.findIndex((row) => row.includes("lux-global-admission")),
    );
    const record =
      "SELECT data FROM lux_records WHERE owner=$1 AND kind=$2 AND id=$3";
    assert(locked.length > 5 && locked.length < statements.length);
    assert.equal(reads(locked, "SELECT concurrent_runs,monthly_cents"), 1);
    const first = locked.findIndex((row) =>
      row.startsWith("INSERT INTO lux_records"),
    );
    assert.equal(reads(locked.slice(0, first), record), 0);
    assert.equal(
      reads(statements.slice(0, statements.indexOf(locked[first]!)), record),
      2,
    );
    const [run] = await store.list("run");
    assert.equal(run!.snapshot.agent.name, "cart");
    assert.equal(run!.snapshot.agent.task, "Check cart.");
    assert.equal(run!.snapshot.project.id, project.id);
    assert.equal(run!.snapshot.project.origin, "https://cart.example.com");
    assert.equal((await store.get("agent", agent.id)).name, "cart");
    assert.equal(await spent(), 100);

    // The limits that were read once still hold.
    const next = await create("search");
    await limit(1);
    await assert.rejects(enqueue(store, next.agent.id), /capacity is full/);
    await limit(20, 150);
    await assert.rejects(
      enqueue(store, next.agent.id),
      /monthly spending limit/,
    );
    assert.equal(await spent(), 100);
    await limit(20, 200);
    const started = await enqueue(store, next.agent.id);
    assert.equal(started.snapshot.project.id, next.project.id);
    assert.equal(await spent(), 200);
    await limit(20);

    // Two accounts that both saw one free place don't both take it.
    const last = await Promise.all(
      [store, neighbor].map(async (account) => ({
        account,
        agent: (await create("last", account)).agent,
      })),
    );
    for (const active of await store.active())
      await store.update("run", active.id, { state: "completed" });
    await limit(1);
    const race = await Promise.allSettled(
      last.map(({ account, agent }) => enqueue(account, agent.id)),
    );
    assert.deepEqual(race.map(({ status }) => status).toSorted(), [
      "fulfilled",
      "rejected",
    ]);
    await limit(20);

    const moved = await create("pay");
    const runs = (await store.list("run")).length;
    await store.update("agent", moved.agent.id, {
      nativeRegression: { origin: "https://old.example.com" },
    } as object);
    await assert.rejects(
      enqueue(store, moved.agent.id),
      /target origin changed/,
    );
    assert.equal((await store.list("run")).length, runs);
  } finally {
    await f.close();
  }
});
