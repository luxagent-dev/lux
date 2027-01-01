// The oldest waiting time gets a company's next free slot, however its retries
// and newer schedules are ordered.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { enterpriseFixture } from "./enterprise-fixture.ts";
import { enterpriseStorage } from "./enterprise-storage.ts";
import { changeAllowance } from "../src/account-allowances.ts";
import { agentSchema, projectSchema, type Agent } from "../src/domain.ts";
import { PostgresStore } from "../src/postgres.ts";
import { seal } from "../src/secrets.ts";
import { scheduleTick, startScheduled } from "./scheduled-start.ts";

test(
  "free slots go to the oldest schedules that can use them",
  { skip: !process.env.LUX_TEST_DATABASE_URL },
  async (t) => {
    process.env.NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY = "pk_test_offline";
    process.env.CLERK_WEBHOOK_SIGNING_SECRET = "offline";
    const f = await enterpriseFixture("schedule-order");
    t.after(() => f.close());
    const storage = await enterpriseStorage();
    t.after(() => storage.close());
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
    const due = Date.now() - 1000;
    const clear = () =>
      f.pool.query(
        "UPDATE lux_records SET data=data-'nextRunAt' WHERE kind='agent'",
      );
    const company = async (
      count: number,
      slots: number,
      schedule: (index: number) => Partial<Agent>,
    ) => {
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
          projectSchema.parse({ origin: `https://order${i}.example.test` }),
        );
        const agent = await store.insert("agent", {
          ...agentSchema.parse({
            projectId: project.id,
            execution: "local_worker",
            maxCostCents: 100,
            intervalMinutes: 1440,
          }),
          nextRunAt: due,
          ...schedule(i),
        });
        ids.push(agent.id);
      }
      const started = async () =>
        (await store.active()).reverse().map((run) => run.agentId);
      return { store, ids, started };
    };
    // The oldest five have little of their hour left.
    const waiting = (i: number) => ({
      scheduleWaitingSince: due - (i < 5 ? 3580000 : 60000) + i,
    });
    const cron = () => ({ intervalMinutes: 0, cronExpression: "0 * * * *" });

    await t.test("a retry keeps its place ahead of a new time", async () => {
      await clear();
      // Retry times can be in any order, also when the original times tie.
      const times = [
        { ...cron(), nextRunAt: due - 15000 },
        { nextRunAt: due, scheduleWaitingSince: due - 50 * 60000 },
        { nextRunAt: due - 1000, scheduleWaitingSince: due - 50 * 60000 },
      ];
      const { store, ids, started } = await company(3, 1, (i) => times[i]!);
      for (const expected of [1, 2, 0]) {
        await scheduleTick();
        assert.deepEqual(await started(), [ids[expected]]);
        for (const id of ids) {
          const agent = await store.get("agent", id);
          assert.equal(agent.skippedScheduledRuns, undefined);
          if (agent.scheduleWaitingSince)
            await store.update("agent", id, { nextRunAt: due });
        }
        for (const run of await store.active())
          await store.update("run", run.id, { state: "completed" });
        await store.query("DELETE FROM lux_jobs WHERE owner=$1", [store.owner]);
      }
    });
    for (const shape of [[30], [15, 15], [13, 13, 13]])
      await t.test(`${shape.join("+")} retries fill five slots`, async () => {
        await clear();
        const companies = [];
        for (const size of shape)
          companies.push(await company(size, 5, waiting));
        await scheduleTick();
        for (const { store, ids, started } of companies) {
          assert.deepEqual(await started(), ids.slice(0, 5));
          for (const id of ids)
            assert.equal(
              (await store.get("agent", id)).skippedScheduledRuns,
              undefined,
            );
        }
      });
    await t.test("one batch fills ten slots", async () => {
      await clear();
      const { ids, started } = await company(30, 10, waiting);
      await scheduleTick();
      assert.deepEqual(await started(), ids.slice(0, 10));
    });
    for (const limit of ["project", "hosted"])
      await t.test(`a full ${limit} limit holds up only itself`, async () => {
        await clear();
        const { store, ids, started } = await company(21, 5, (i) =>
          i < 20 ? waiting(i + 5) : cron(),
        );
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
          await startScheduled(store, active.id);
        } else {
          const fill = await company(5, 5, () => ({
            execution: "openai_hosted",
          }));
          for (const id of fill.ids) await startScheduled(fill.store, id);
          assert.equal((await fill.started()).length, 5);
        }
        for (const id of ids.slice(0, 20))
          await store.update(
            "agent",
            id,
            limit === "project"
              ? { projectId: first.projectId }
              : { execution: "openai_hosted" },
          );
        await scheduleTick();
        assert.deepEqual(
          (await started()).filter((id) => ids.includes(id)),
          [last],
        );
      });
  },
);
