// Count admitted runs separately from saved investigations and waiting starts.
// Only local Git and model metadata are available. No worker starts.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { PostgresStore } from "../src/postgres.ts";
import { enqueueScheduled, startQueuedRun } from "../src/hosted-runs.ts";
import { seal } from "../src/secrets.ts";
import { enterpriseFixture } from "./enterprise-fixture.ts";
import { enterpriseStorage } from "./enterprise-storage.ts";
import { publicGithub } from "./public-github.ts";

test(
  "investigations take turns on the branch they read",
  {
    skip: !process.env.LUX_TEST_DATABASE_URL,
  },
  async (t) => {
    const f = await enterpriseFixture("repository-admission");
    t.after(f.close);
    const storage = await enterpriseStorage();
    t.after(storage.close);
    const branches = ["main", "next"];
    const github = publicGithub({
      "acme/shop": branches,
      "acme/other": ["main"],
    });
    t.after(github.restore);
    Object.assign(process.env, {
      NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY: "pk_test_offline",
      CLERK_SECRET_KEY: "sk_test_offline",
      CLERK_WEBHOOK_SIGNING_SECRET: "offline",
    });
    async function workspace() {
      const user = "user_" + randomUUID().replaceAll("-", "");
      const owner = "clerk:" + user;
      const store = new PostgresStore(owner);
      await store.query(
        "INSERT INTO lux_openai_keys(owner,value,validated) VALUES($1,$2,true)",
        [owner, seal("offline", owner + ":openai")],
      );
      const create = async (branch?: string, repo = "shop") => {
        const r = await f.call(user, "/setup", "POST", {
          project: { origin: "https://github.com/acme/" + repo },
          reuseProject: true,
          agent: { branch, maxMinutes: 1, maxCostCents: 100 },
        });
        assert.equal(r.status, 201, JSON.stringify(r.data));
        return r.data.agent.id as string;
      };
      const start = (id: string) =>
        f.call(user, "/agents/" + id + "/runs", "POST", {});
      const release = async () => {
        for (const run of await store.active())
          await store.update("run", run.id, {
            state: "completed",
            completedAt: new Date().toISOString(),
          });
      };
      return { store, create, start, release };
    }
    for (const [first, second] of [
      [undefined, "main"],
      ["main", undefined],
      [undefined, undefined],
      ["main", "main"],
      ["main", "next"],
    ] as const) {
      for (const together of [false, true]) {
        await t.test(
          [
            first ?? "default",
            second ?? "default",
            together ? "together" : "in order",
          ].join(" "),
          async (t) => {
            const { store, create, start, release } = await workspace();
            t.after(release);
            const a = await create(first),
              b = await create(second);
            assert.notEqual(a, b);
            const results = together
              ? await Promise.all([start(a), start(b)])
              : [await start(a), await start(b)];
            const runs = await store.list("run");
            assert.equal(runs.length, second === "next" ? 2 : 1);
            assert.equal((await store.list("agent")).length, 2);
            if (second === "next") return;
            const wait = results.find((r) => r.status === 202);
            assert.equal(results.filter((r) => r.status === 201).length, 1);
            assert.equal(wait?.data.reason, "scope");
            assert.equal(wait?.data.waitingForRunId, runs[0]!.id);
            assert.match(wait?.data.message, /Waiting for/);
            const id = runs[0]!.agentId === a ? b : a;
            assert.equal(
              (await store.get("agent", id)).queuedStart?.id,
              wait?.data.id,
            );
            await startQueuedRun(store, id);
            assert.equal((await store.list("run")).length, 1);
            await release();
            await startQueuedRun(store, id);
            assert.equal((await store.list("run")).length, 2);
            assert.equal((await store.active())[0]?.agentId, id);
            assert.equal((await store.get("agent", id)).queuedStart, undefined);
          },
        );
      }
    }
    await t.test(
      "other repositories and workspaces have their own turns",
      async (t) => {
        const one = await workspace(),
          two = await workspace();
        t.after(one.release);
        t.after(two.release);
        assert.equal((await one.start(await one.create("main"))).status, 201);
        assert.equal(
          (await one.start(await one.create("main", "other"))).status,
          201,
        );
        assert.equal((await two.start(await two.create("main"))).status, 201);
        assert.equal((await one.store.active()).length, 2);
        assert.equal((await two.store.active()).length, 1);
      },
    );
    await t.test(
      "a schedule keeps its due time and starts once the branch is free",
      async (t) => {
        const { store, create, start, release } = await workspace();
        t.after(release);
        const a = await create("main"),
          b = await create();
        assert.equal((await start(a)).status, 201);
        const due = Date.now() - 1000;
        await store.update("agent", b, {
          intervalMinutes: 1440,
          nextRunAt: due,
        });
        await enqueueScheduled(store, b);
        assert.equal((await store.get("agent", b)).scheduleWaitingSince, due);
        assert.equal((await store.list("run")).length, 1);
        await release();
        await store.update("agent", b, { nextRunAt: Date.now() - 1 });
        await enqueueScheduled(store, b);
        const saved = await store.get("agent", b);
        assert.equal(saved.scheduleWaitingSince, undefined);
        assert.equal(saved.skippedScheduledRuns, undefined);
        assert.equal(saved.scheduledRunsTotal, 1);
        assert.equal((await store.active())[0]?.agentId, b);
      },
    );
  },
);
