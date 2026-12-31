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
    const run = (rows: Awaited<ReturnType<typeof dueSchedules>>) =>
      withAutomationDispatch(() =>
        runScheduleBatch(rows, Date.now() + 9000, (row) =>
          enqueueScheduled(store, row.id, row.defer),
        ),
      );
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
      await run(rows);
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
      await run(await dueSchedules(1));
      const active = await store.active();
      assert.equal(active.length, 1);
      await store.update("run", active[0]!.id, { state: "completed" });
      assert.equal(active[0]!.agentId, second.id, "the retry gets the slot");
      assert.equal(
        (await store.get("agent", first.id)).scheduleWaitingSince,
        due - 15000,
      );
    });
    // Retry times can be in reverse order even when the original times tie.
    await store.update("agent", first.id, {
      scheduleWaitingSince: due - 60000,
      nextRunAt: due,
    });
    await store.update("agent", second.id, {
      scheduleWaitingSince: due - 60000,
      nextRunAt: due - 1000,
    });
    assert.deepEqual(
      (await dueSchedules(0)).map((row) => row.id),
      [first.id, second.id],
    );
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
    // Plain intervals have no missed-time deadline, but a directory outage
    // that leaves the entire queue due must not hide the last row forever.
    const recent: string[][] = [];
    for (let tick = 0; tick < 12; tick++) {
      const rows = await dueSchedules(tick);
      recent.push(rows.map((row) => row.id));
      if (recent.length === 4) {
        assert.deepEqual(new Set(recent.flat()), new Set(ids));
        recent.shift();
      }
    }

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
      let previous: string[] = [];
      for (const tick of [0, 1, 2, 3]) {
        const rows = await dueSchedules(tick);
        assert.equal(rows.length, 20);
        assert.equal(rows[0]!.id, ids[0]);
        const current = rows.map((row) => row.id);
        if (tick)
          assert.deepEqual(new Set([...previous, ...current]), new Set(ids));
        previous = current;
      }
      // Even with a free slot, row 21 must wait for the omitted retry.
      const rows = await dueSchedules(1);
      const tail = rows.find((row) => row.id === last);
      assert.ok(tail);
      assert.equal(rows[0]!.defer, false);
      assert.equal(tail.defer, true);
      await run([tail]);
      assert.equal((await store.active()).length, 0);
      assert.equal((await store.get("agent", last)).scheduleWaitingSince, due);
    });

    await store.update("agent", last, { nextRunAt: undefined });
    const owners = new Set([store.owner]);
    for (const count of [1, 10, 20, 21]) {
      while (owners.size <= count) {
        const owner = `workspace:${randomUUID()}`;
        owners.add(owner);
        await store.query(
          `INSERT INTO lux_records(owner,kind,id,data)
           VALUES($1,'agent',gen_random_uuid(),$2)`,
          [owner, { cronExpression: "0 * * * *", nextRunAt: due }],
        );
      }
      await t.test(`20 retries plus ${count} single schedules`, async () => {
        const bound = Math.ceil((20 + count) / 20);
        const recent: string[][] = [];
        for (let tick = 0; tick <= 4 * owners.size; tick++) {
          const rows = await dueSchedules(tick);
          assert.equal(rows.length, 20);
          assert.equal(new Set(rows.map((row) => row.id)).size, 20);
          recent.push(rows.map((row) => row.owner));
          if (recent.length === bound) {
            assert.deepEqual(
              new Set(recent.flat()),
              new Set(owners),
              `through tick ${tick}`,
            );
            recent.shift();
          }
        }
      });
      if (count <= 10) {
        await store.update("agent", last, {
          nextRunAt: due,
          scheduleWaitingSince: undefined,
        });
        await t.test(`row 21 beside ${count} single schedules`, async () => {
          let previous = false;
          for (let tick = 0; tick <= 4; tick++) {
            const rows = await dueSchedules(tick);
            const current = rows.some((row) => row.id === last);
            if (tick) assert.ok(previous || current, `through tick ${tick}`);
            previous = current;
          }
        });
        await store.update("agent", last, { nextRunAt: undefined });
      }
    }

    await t.test(
      "waiting schedules keep their turn alongside ready workspaces",
      async (t) => {
        await store.query(
          "DELETE FROM lux_records WHERE kind='agent' AND owner=ANY($1)",
          [[...owners]],
        );
        const due = Math.floor(Date.now() / 60000) * 60000 - 600000;
        let now = due;
        t.mock.method(Date, "now", () => now);
        const time = new Date(due);
        const schedule = {
          cronExpression: `${time.getUTCMinutes()} ${time.getUTCHours()} * * *`,
          nextRunAt: due,
        };
        await store.query(
          `WITH projects AS (
               INSERT INTO lux_records(owner,kind,id,data)
               SELECT 'clerk:'||gen_random_uuid(),'project',gen_random_uuid(),
                 '{"origin":"https://github.com/acme/shop"}' FROM generate_series(1,40)
               RETURNING owner,id
             )
             INSERT INTO lux_records(owner,kind,id,data)
             SELECT owner,'agent',gen_random_uuid(),$1::jsonb||jsonb_build_object('projectId',id)
             FROM projects`,
          [schedule],
        );
        await store.query(
          `INSERT INTO lux_jobs(owner,run_id,token_hash,token_box,attempt_id,expires_at)
             VALUES ($1,gen_random_uuid(),'offline','offline',gen_random_uuid(),now()+interval '1 hour')`,
          [store.owner],
        );

        const waiting: string[] = [];
        for (let i = 0; i < 4; i++) {
          const agent = await create(i + 30, due);
          await store.update("agent", agent.id, {
            ...schedule,
            intervalMinutes: 0,
          });
          waiting.push(agent.id);
        }
        // Retire ready rows as each batch selects them. Run admission for
        // the waiting workspace so the test checks the saved times.
        const ready = new Set<string>();
        for (let tick = 0; tick < 3; tick++) {
          now = due + tick * 60000 + 5000;
          const rows = await dueSchedules(tick);
          await withAutomationDispatch(() =>
            runScheduleBatch(rows, now + 9000, async (row) => {
              if (row.standby) assert.ok(row.defer);
              if (row.owner === store.owner)
                return enqueueScheduled(store, row.id, row.defer);
              if (!row.defer) ready.add(row.id);
            }),
          );
          await store.query(
            "DELETE FROM lux_records WHERE kind='agent' AND id=ANY($1)",
            [[...ready]],
          );
        }
        assert.equal(ready.size, 40);
        const agents = await Promise.all(
          waiting.map((id) => store.get("agent", id)),
        );
        assert.equal(agents.filter((a) => a.skippedScheduledRuns).length, 0);
        assert.deepEqual(
          agents.map((a) => a.scheduleWaitingSince),
          Array(4).fill(due),
        );
        // Once the slot opens, a retry on its last timely check must get
        // a turn before expired times and times that can wait another tick.
        await store.query("DELETE FROM lux_jobs WHERE owner=$1", [store.owner]);
        now += 120000;
        await store.query(
          `INSERT INTO lux_records(owner,kind,id,data)
           SELECT 'clerk:'||gen_random_uuid(),'agent',gen_random_uuid(),
             $1::jsonb||jsonb_build_object('nextRunAt', $2::bigint -
               CASE WHEN i<=20 THEN 180000 ELSE 0 END)
           FROM generate_series(1,40) i`,
          [schedule, now],
        );
        const batch = await dueSchedules(0);
        const retry = batch.find((row) => row.id === waiting[0]);
        assert.ok(retry && !retry.defer);
        await run([retry]);
        assert.deepEqual(
          (await store.active()).map((r) => r.agentId),
          [waiting[0]],
        );

        // Times that need to advance must still take a turn alongside
        // intervals that stay due for more than one batch.
        await store.query(
          "DELETE FROM lux_records WHERE kind='agent' AND owner=$1",
          [store.owner],
        );
        await store.query(
          `UPDATE lux_records SET data=(data-'cronExpression')||'{"intervalMinutes":60}'
           WHERE kind='agent' AND (data->>'nextRunAt')::bigint=$1`,
          [now],
        );
        const visited = new Set<string>();
        for (let tick = 0; tick < 2; tick++) {
          for (const row of await dueSchedules(tick)) {
            if (!row.standby) visited.add(row.id);
          }
        }
        assert.equal(visited.size, 40);
      },
    );
  },
);
