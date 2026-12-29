// Exercise the real selection query and admission, without launching workers.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { enterpriseFixture } from "./enterprise-fixture.ts";
import { enterpriseStorage } from "./enterprise-storage.ts";
import { changeAllowance } from "../src/account-allowances.ts";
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
  "uneven schedule queues",
  { skip: !process.env.LUX_TEST_DATABASE_URL },
  async (t) => {
    process.env.NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY = "pk_test_offline";
    process.env.CLERK_WEBHOOK_SIGNING_SECRET = "offline";
    const f = await enterpriseFixture("schedule-batch");
    t.after(() => f.close());
    const storage = await enterpriseStorage();
    t.after(() => storage.close());
    const due = Date.now() - 1000;
    const seed = async (count: number, waiting: boolean) => {
      const owner = `workspace:${randomUUID()}`;
      const result = await f.pool.query<{ id: string }>(
        `INSERT INTO lux_records(owner,kind,id,data)
         SELECT $1,'agent',gen_random_uuid(),$2::jsonb FROM generate_series(1,$3)
         RETURNING id`,
        [
          owner,
          {
            cronExpression: "0 * * * *",
            nextRunAt: due,
            scheduleWaitingSince: waiting ? due - 60000 : undefined,
          },
          count,
        ],
      );
      return result.rows.map((row) => row.id);
    };
    const clear = () =>
      f.pool.query(
        "UPDATE lux_records SET data=data-'nextRunAt' WHERE kind='agent'",
      );
    for (const shape of [
      [30],
      [15, 15],
      [19, 2],
      [19, 2, 1],
      [20, 19, 2],
      [2, 13, 13, 1, 13],
    ]) {
      for (const waiting of [false, true]) {
        await t.test(
          `${shape.join("+")} ${waiting ? "waiting" : "fresh"}`,
          async () => {
            await clear();
            const queues = await Promise.all(
              shape.map((n) => seed(n, waiting)),
            );
            const ids = queues.flat();
            const bound = Math.ceil(ids.length / 20);
            const recent: string[][] = [];
            for (let tick = 0; tick < 12 * bound; tick++) {
              const rows = await dueSchedules(tick);
              assert.equal(rows.length, 20);
              assert.equal(new Set(rows.map((row) => row.id)).size, 20);
              for (const queue of queues) {
                const selected = rows.filter((row) => queue.includes(row.id));
                for (const [index, row] of selected.entries()) {
                  assert.equal(row.defer, queue[index] !== row.id);
                }
              }
              recent.push(rows.map((row) => row.id));
              if (recent.length === bound) {
                assert.deepEqual(
                  new Set(recent.flat()),
                  new Set(ids),
                  `through tick ${tick}`,
                );
                recent.shift();
              }
            }
          },
        );
      }
    }

    // Queue local jobs so two companies can reserve ten slots without
    // changing the platform's five-run hosted cap. No worker consumes them.
    Object.assign(process.env, {
      LUX_MONTHLY_CENTS: "100000",
      LUX_RUNTIME: "local",
      LUX_LOCAL_INSTANCE: `lux-local-${"a".repeat(16)}`,
      LUX_WORKER_IMAGE: `sha256:${"b".repeat(64)}`,
      LUX_WORKER_ORIGIN: "http://host.containers.internal:3100",
      LUX_WORKER_SECCOMP: "/offline/chromium.json",
    });
    const company = async (count: number, slots = 5) => {
      const user = `user_${randomUUID().replaceAll("-", "")}`;
      const { data } = await f.call(user, "/workspaces", "POST", {
        name: "Acme",
      });
      const store = new PostgresStore(data.owner);
      assert.match(store.owner, /^workspace:/);
      await changeAllowance(store, `clerk:${user}`, {
        concurrentRuns: slots,
        monthlyCents: 10000,
        applyToUserLimits: true,
        reason: "Run independent schedules",
      });
      await store.query(
        "INSERT INTO lux_openai_keys(owner,value,validated) VALUES($1,$2,true)",
        [store.owner, seal("offline", `${store.owner}:openai`)],
      );
      const ids: string[] = [];
      for (let i = 0; i < count; i++) {
        const project = await store.insert(
          "project",
          projectSchema.parse({ origin: `https://batch${i}.example.test` }),
        );
        const agent = await store.insert("agent", {
          ...agentSchema.parse({
            projectId: project.id,
            execution: "local_worker",
            maxCostCents: 100,
            ...(count === 1
              ? { cronExpression: "0 * * * *" }
              : { intervalMinutes: 1440 }),
          }),
          nextRunAt: due,
          // The oldest five are on their last attempt. Renewal would skip them.
          scheduleWaitingSince:
            count === 1 ? undefined : due - (i < 5 ? 3580000 : 60000) + i,
        });
        ids.push(agent.id);
      }
      return { store, ids };
    };
    const run = (rows: Awaited<ReturnType<typeof dueSchedules>>) =>
      withAutomationDispatch(() =>
        runScheduleBatch(rows, Date.now() + 9000, (row) =>
          enqueueScheduled(new PostgresStore(row.owner), row.id, row.defer),
        ),
      );
    await t.test(
      "renewal cannot claim a slot or report a capacity rejection",
      async () => {
        await clear();
        const { store, ids } = await company(30);
        const last = ids.at(-1)!;
        const tail = (await dueSchedules(1)).find((row) => row.id === last);
        assert.ok(tail?.defer);
        const initial = await store.get("agent", last);
        await run([tail]);
        const renewed = await store.get("agent", last);
        assert.equal(
          renewed.scheduleWaitingSince,
          initial.scheduleWaitingSince,
        );
        assert.ok(renewed.nextRunAt! > Date.now());
        await store.update("agent", last, {
          nextRunAt: due,
          scheduleWaitingSince: Date.now() - 3590000,
        });
        await run([tail]);
        assert.equal((await store.active()).length, 0);
        const expired = await store.get("agent", last);
        assert.equal(expired.scheduleWaitingSince, undefined);
        assert.equal(
          expired.lastScheduleSkipReason,
          "The scheduled time was missed.",
        );
      },
    );
    for (const start of [0, 1, 2, 3]) {
      if (start < 2)
        await t.test(
          `five single crons leave on start from tick ${start}`,
          async () => {
            await clear();
            const blocked = new Set(await seed(19, true));
            const singles = [];
            for (let i = 0; i < 5; i++) singles.push(await company(1));
            for (const tick of [start, start + 1]) {
              const rows = await dueSchedules(tick);
              await run(rows.filter((row) => !blocked.has(row.id)));
            }
            const runs = await Promise.all(
              singles.map(({ store }) => store.active()),
            );
            assert.deepEqual(
              runs.flat().map((r) => r.agentId),
              singles.flatMap(({ ids }) => ids),
            );
          },
        );
      for (const shape of [[30], [15, 15], [13, 13, 13]]) {
        await t.test(
          `${shape.join("+")} waiting fill five slots each on tick ${start}`,
          async () => {
            await clear();
            const companies = [];
            for (const size of shape) companies.push(await company(size));
            await run(await dueSchedules(start));
            for (const { store, ids } of companies) {
              const started = (await store.active())
                .reverse()
                .map((r) => r.agentId);
              assert.deepEqual(started, ids.slice(0, 5));
              for (const id of started) {
                const agent = await store.get("agent", id);
                assert.equal(agent.skippedScheduledRuns, undefined);
                assert.equal(agent.scheduleWaitingSince, undefined);
              }
            }
          },
        );
      }
    }
    await t.test("ten local slots go to the ten oldest retries", async () => {
      await clear();
      const { store, ids } = await company(30, 10);
      await run(await dueSchedules(1));
      assert.deepEqual(
        (await store.active()).reverse().map((r) => r.agentId),
        ids.slice(0, 10),
      );
    });
    for (const limit of ["project", "hosted"]) {
      await t.test(`row 21 starts behind a full ${limit} limit`, async () => {
        await clear();
        const { store, ids } = await company(21);
        const waiting = ids.slice(0, 20);
        const last = ids[20]!;
        const first = await store.get("agent", ids[0]!);
        if (limit === "project") {
          await store.query(
            "INSERT INTO lux_project_limits(owner,project_id,concurrent_runs) VALUES($1,$2,1)",
            [store.owner, first.projectId],
          );
          const active = await store.insert("agent", {
            ...agentSchema.parse({ ...first, role: "independent" }),
            nextRunAt: due,
          });
          await enqueueScheduled(store, active.id);
          assert.equal((await store.active()).length, 1);
        } else {
          const fill = await company(5);
          for (const id of fill.ids) {
            await fill.store.update("agent", id, {
              execution: "openai_hosted",
            });
            await enqueueScheduled(fill.store, id);
          }
          assert.equal((await fill.store.active()).length, 5);
        }
        for (const id of waiting)
          await store.update("agent", id, {
            ...(limit === "project"
              ? { projectId: first.projectId }
              : { execution: "openai_hosted" as const }),
            scheduleWaitingSince: due - 60000,
          });
        await store.update("agent", last, {
          intervalMinutes: 0,
          cronExpression: "0 * * * *",
          scheduleWaitingSince: undefined,
        });
        for (const tick of [0, 1]) {
          const rows = await dueSchedules(tick);
          assert.ok(rows.length <= 20);
          await run(rows);
          // Make the retries due again, as they would be one minute later.
          for (const id of ids)
            if ((await store.get("agent", id)).scheduleWaitingSince)
              await store.update("agent", id, { nextRunAt: due });
        }
        const started = (await store.active()).filter((r) =>
          ids.includes(r.agentId),
        );
        assert.deepEqual(
          started.map((r) => r.agentId),
          [last],
          limit,
        );
        assert.equal(started[0]!.execution, "local_worker");
        assert.equal(
          (await store.get("agent", last)).skippedScheduledRuns,
          undefined,
        );
      });
    }
  },
);
