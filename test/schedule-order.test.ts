// A rotating batch must not give a later schedule the last slot in a company.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { enterpriseFixture } from "./enterprise-fixture.ts";
import { enterpriseStorage } from "./enterprise-storage.ts";
import {
  runScheduleBatch,
  withAutomationDispatch,
} from "../src/automation-grants.ts";
import { dueSchedules } from "../src/dispatch.ts";
import { agentSchema, projectSchema } from "../src/domain.ts";
import { enqueueScheduled } from "../src/hosted-runs.ts";
import { PostgresStore } from "../src/postgres.ts";
import { seal } from "../src/secrets.ts";

test(
  "the earliest schedule gets the company's only slot on odd and even ticks",
  { skip: !process.env.LUX_TEST_DATABASE_URL },
  async (t) => {
    process.env.NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY = "pk_test_offline";
    process.env.CLERK_WEBHOOK_SIGNING_SECRET = "offline";
    const f = await enterpriseFixture("schedule-order");
    t.after(() => f.close());
    const user = `user_${randomUUID().replaceAll("-", "")}`;
    const { data } = await f.call(user, "/workspaces", "POST", {
      name: "Acme",
    });
    const store = new PostgresStore(data.owner);
    assert.match(store.owner, /^workspace:/);
    const storage = await enterpriseStorage();
    t.after(() => storage.close());
    await store.query(
      "INSERT INTO lux_limits(owner,concurrent_runs,monthly_cents) VALUES($1,1,10000)",
      [store.owner],
    );
    await store.query(
      "INSERT INTO lux_openai_keys(owner,value,validated) VALUES($1,$2,true)",
      [store.owner, seal("offline", `${store.owner}:openai`)],
    );
    const create = async (index: number, nextRunAt: number) => {
      const project = await store.insert(
        "project",
        projectSchema.parse({ origin: `https://order${index}.example.test` }),
      );
      return store.insert("agent", {
        ...agentSchema.parse({
          projectId: project.id,
          intervalMinutes: 1440,
          maxCostCents: 100,
        }),
        nextRunAt,
      });
    };

    const due = Date.now() - 1000;
    const first = await create(0, due);
    const second = await create(1, due);
    const results = [];
    for (const tick of [0, 1, 2, 3]) {
      // Give the newer record an earlier due time for the last two ticks.
      const earlier = tick < 2 ? first : second;
      const later = tick < 2 ? second : first;
      await store.update("agent", first.id, { nextRunAt: due });
      await store.update("agent", second.id, {
        nextRunAt: tick < 2 ? due : due - 1,
      });
      const rows = await dueSchedules(tick);
      assert.equal(rows.length, 2);
      await withAutomationDispatch(() =>
        runScheduleBatch(rows, Date.now() + 9000, (row) =>
          enqueueScheduled(store, row.id),
        ),
      );
      const active = await store.active();
      assert.equal(active.length, 1);
      results.push({
        tick,
        selected: rows[0]!.id === earlier.id && rows[1]!.id === later.id,
        started: active[0]!.agentId === earlier.id ? "earlier" : "later",
        waiting:
          (await store.get("agent", later.id)).scheduleWaitingSince === due,
      });
      await store.update("run", active[0]!.id, { state: "completed" });
      for (const agent of [first, second])
        await store.update("agent", agent.id, {
          scheduleWaitingSince: undefined,
          lastScheduledRunAt: undefined,
        });
    }
    await t.test("a retry keeps its place ahead of a new cron", async () => {
      const since = due - 50 * 60000;
      await store.update("agent", first.id, { nextRunAt: due });
      await store.update("agent", second.id, { nextRunAt: since });
      // Occupy the slot and let admission set the retry and original time.
      await withAutomationDispatch(async () => {
        await enqueueScheduled(store, first.id);
        await enqueueScheduled(store, second.id);
      });
      const retry = await store.get("agent", second.id);
      assert.equal(retry.scheduleWaitingSince, since);
      assert.ok(retry.nextRunAt! > due);
      await store.update("run", (await store.active())[0]!.id, {
        state: "completed",
      });
      // The retry is eligible 15 seconds after the new cron came due.
      await store.update("agent", second.id, { nextRunAt: due });
      await store.update("agent", first.id, {
        intervalMinutes: 0,
        cronExpression: "0 * * * *",
        nextRunAt: due - 15000,
      });
      const rows = await dueSchedules(1);
      await withAutomationDispatch(() =>
        runScheduleBatch(rows, Date.now() + 9000, (row) =>
          enqueueScheduled(store, row.id),
        ),
      );
      const active = await store.active();
      assert.equal(active.length, 1);
      await store.update("run", active[0]!.id, { state: "completed" });
      assert.equal(active[0]!.agentId, second.id, "the retry gets the slot");
      assert.equal(
        (await store.get("agent", first.id)).scheduleWaitingSince,
        due - 15000,
      );
    });
    for (const agent of [first, second])
      await store.update("agent", agent.id, { nextRunAt: undefined });

    // The limit must not admit a later row at the expense of an earlier one.
    const ids: string[] = [];
    for (let i = 0; i < 21; i++) ids.push((await create(i + 2, due)).id);
    const batches = [];
    for (const tick of [0, 1]) {
      const rows = await dueSchedules(tick);
      batches.push(rows.map((row) => ids.indexOf(row.id)));
    }
    const prefix = ids.slice(0, 20).map((_, index) => index);
    assert.deepEqual(
      { results, batches },
      {
        results: [0, 1, 2, 3].map((tick) => ({
          tick,
          selected: true,
          started: "earlier",
          waiting: true,
        })),
        batches: [prefix, prefix],
      },
    );

    for (const id of ids.slice(0, 20))
      await store.update("agent", id, {
        scheduleWaitingSince: due - 60000,
        nextRunAt: due - 1000,
      });
    const last = ids[20]!;
    await store.update("agent", last, {
      intervalMinutes: 0,
      cronExpression: "0 * * * *",
    });
    await t.test("row 21 gets a turn behind 20 retries", async () => {
      const seen = new Set<string>();
      for (const tick of [0, 1]) {
        const rows = await dueSchedules(tick);
        assert.equal(rows.length, 20);
        assert.equal(rows[0]!.id, ids[0]);
        for (const row of rows) seen.add(row.id);
      }
      assert.deepEqual(seen, new Set(ids));
    });

    await store.update("agent", last, { nextRunAt: undefined });
    const owners = new Set([store.owner]);
    for (const count of [1, 10]) {
      while (owners.size <= count) {
        const owner = `workspace:${randomUUID()}`;
        owners.add(owner);
        await store.query(
          `INSERT INTO lux_records(owner,kind,id,data)
           VALUES($1,'agent',gen_random_uuid(),$2)`,
          [owner, { cronExpression: "0 * * * *", nextRunAt: due }],
        );
      }
      await t.test(`20 retries and ${count} small companies`, async () => {
        let previous = new Set<string>();
        for (let tick = 0; tick <= 4 * owners.size; tick++) {
          const rows = await dueSchedules(tick);
          assert.equal(rows.length, 20);
          const current = new Set<string>(rows.map((row) => row.owner));
          if (tick)
            assert.deepEqual(
              new Set([...previous, ...current]),
              owners,
              `ticks ${tick - 1} and ${tick}`,
            );
          previous = current;
        }
      });
    }
  },
);
