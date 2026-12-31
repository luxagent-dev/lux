// Failures: while Lux checks one account's provider key, no other account can
// start or continue a run; runs that start together pass the shared limit; a
// start that finds no space, or whose key is refused, keeps its allowance; a
// full service asks the provider on every retry.
import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { enterpriseFixture } from "./enterprise-fixture.ts";
import { seal } from "../src/secrets.ts";

test(
  "a slow provider does not hold up other accounts' starts",
  { skip: !process.env.LUX_TEST_DATABASE_URL, timeout: 60000 },
  async (t) => {
    const app = await enterpriseFixture("admission_lock");
    Object.assign(process.env, {
      CRON_SECRET: "synthetic",
      S3_BUCKET: "synthetic",
      AWS_REGION: "us-east-1",
      CLERK_SECRET_KEY: "synthetic",
      CLERK_WEBHOOK_SIGNING_SECRET: "synthetic",
      NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY: "synthetic",
    });
    // Each account's provider answers when its test says so.
    const checks: string[] = [];
    const answers = new Map<string, Promise<Response>>();
    t.mock.method(globalThis, "fetch", (async (input, init) => {
      const key = new Request(input, init).headers
        .get("authorization")!
        .replace("Bearer ", "");
      checks.push(key);
      return (await answers.get(key))?.clone() ?? Response.json({ id: "m" });
    }) as typeof fetch);
    const hold = (key: string) => {
      let resolve!: (response: Response) => void;
      const promise = new Promise<Response>((done) => (resolve = done));
      answers.set(key, promise);
      return (response = Response.json({ id: "m" })) => resolve(response);
    };
    const asked = async (count: number) => {
      for (let wait = 0; checks.length < count && wait < 200; wait++)
        await new Promise((done) => setTimeout(done, 25));
      assert.equal(checks.length, count);
    };
    const account = async () => {
      const actor = `user_${randomUUID().replaceAll("-", "")}`;
      const owner = `clerk:${actor}`;
      const key = `sk-${actor}`;
      await app.pool.query(
        "INSERT INTO lux_openai_keys(owner,value,validated) VALUES($1,$2,true)",
        [owner, seal(key, `${owner}:openai`)],
      );
      const project = await app.call(actor, "/projects", "POST", {
        name: "Shop",
        origin: `https://${actor}.example.test`,
      });
      const agent = await app.call(actor, "/agents", "POST", {
        projectId: project.data.id,
        name: "Tester",
        task: "Test the shop",
        model: "gpt-6-luna",
      });
      assert.equal(agent.status, 201, JSON.stringify(agent.data));
      return {
        owner,
        key,
        start: () =>
          app.call(actor, `/agents/${agent.data.id}/runs`, "POST", {}),
        usage: async () =>
          Number(
            (
              await app.pool.query(
                "SELECT cents FROM lux_usage WHERE owner=$1",
                [owner],
              )
            ).rows[0]?.cents ?? 0,
          ),
        runs: async () =>
          (
            await app.pool.query(
              "SELECT data FROM lux_records WHERE owner=$1 AND kind='run'",
              [owner],
            )
          ).rows.length,
      };
    };
    const limit = (runs: number) =>
      app.pool.query(
        "INSERT INTO lux_platform_limits(owner,concurrent_runs) VALUES('__platform__',$1) ON CONFLICT(owner) DO UPDATE SET concurrent_runs=$1",
        [runs],
      );
    const within = <T>(work: Promise<T>) =>
      Promise.race([
        work,
        new Promise<never>((_, reject) =>
          setTimeout(
            () => reject(new Error("Another account's start was held up.")),
            5000,
          ).unref(),
        ),
      ]);
    let release = () => {};
    try {
      await limit(50);
      const slow = await account(),
        quick = await account();
      const answer = hold(slow.key);
      release = () => answer();
      const waiting = slow.start();
      await asked(1);
      const started = await within(quick.start());
      assert.equal(started.status, 201, JSON.stringify(started.data));
      answer();
      assert.equal((await waiting).status, 201);

      // Two starts that wait for their providers together share the last place.
      await limit(3);
      const first = await account(),
        second = await account();
      const firstAnswer = hold(first.key),
        secondAnswer = hold(second.key);
      release = () => {
        firstAnswer();
        secondAnswer();
      };
      checks.length = 0;
      const both = [first.start(), second.start()];
      await asked(2);
      release();
      await Promise.all(both);
      const runs = [await first.runs(), await second.runs()];
      assert.deepEqual(runs.toSorted(), [0, 1]);
      const refused = runs[0] ? second : first;
      assert.equal(await refused.usage(), 0);

      // No place is left, so the provider is not asked.
      const late = await account();
      checks.length = 0;
      await late.start();
      assert.equal(await late.runs(), 0);
      assert.equal(checks.length, 0);

      await limit(50);
      const rejected = await account();
      hold(rejected.key)(new Response("{}", { status: 401 }));
      assert((await rejected.start()).status >= 400);
      assert.equal(await rejected.runs(), 0);
      assert.equal(await rejected.usage(), 0);
    } finally {
      release();
      await app.close();
    }
  },
);
