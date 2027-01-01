import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mock } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import {
  changeAllowance,
  settleReservation,
} from "../src/account-allowances.ts";
import { dispatch, queuedSchedules } from "../src/dispatch.ts";
import { agentSchema, projectSchema } from "../src/domain.ts";
import { activeRunCount, hostedRunCount } from "../src/hosted-runs.ts";
import { PostgresStore } from "../src/postgres.ts";
import { seal } from "../src/secrets.ts";
import { noHostedWorkers } from "../src/worker-host.ts";
import type { nativeIdentityFixture } from "./enterprise-identity.ts";
import { directoryCompany, directoryGrant } from "./directory-company.ts";
import { publicGithub } from "./public-github.ts";
import { captureScheduleWaits } from "../src/schedule-waits.ts";
import { scheduleTick, startScheduled } from "./scheduled-start.ts";

export async function directorySchedules(
  user: string,
  directory: ReturnType<typeof nativeIdentityFixture>["state"],
) {
  const personal = new PostgresStore(`clerk:${user}`);
  const owners = Array.from({ length: 20 }, () => `workspace:${randomUUID()}`);
  const clearSchedules = async () => {
    await personal.query("DELETE FROM lux_jobs WHERE owner=ANY($1)", [owners]);
    await personal.query("DELETE FROM lux_reservations WHERE owner=ANY($1)", [
      owners,
    ]);
    await personal.query("DELETE FROM lux_records WHERE owner=ANY($1)", [
      owners,
    ]);
  };
  let due = Date.now() - 1000;
  // Twelve hours away, so no schedule becomes due again during this test.
  const cronExpression = `0 ${(new Date().getUTCHours() + 12) % 24} * * *`;
  const seedSchedule = async (
    store: PostgresStore,
    automationId: string,
    index: number,
    scheduledRuns: number,
  ) => {
    const project = await store.insert(
      "project",
      projectSchema.parse({ origin: `https://directory${index}.example.test` }),
    );
    const { id } = await store.insert("agent", {
      ...agentSchema.parse({
        projectId: project.id,
        cronExpression,
        scheduleWindow: { maxRunsPerMonth: 2 },
        execution: "local_worker",
        maxCostCents: 100,
      }),
      nextRunAt: due,
      scheduledMonth: new Date().toISOString().slice(0, 7),
      scheduledRuns,
    });
    await directoryGrant(store, personal.owner, id, automationId);
    return id;
  };
  for (const [index, owner] of owners.entries()) {
    const store = new PostgresStore(owner);
    const automationId = await directoryCompany(store, personal.owner, index);
    await seedSchedule(store, automationId, index, 1);
  }
  const schedules = async () =>
    (
      await personal.query(
        "SELECT owner,data FROM lux_records WHERE owner=ANY($1) AND kind='agent' ORDER BY sequence",
        [owners],
      )
    ).rows;
  const original = await schedules();
  assert.equal(original.length, 20);
  try {
    directory.membershipFailureAfter = 0;
    // An expired personal request is handled only if dispatch reaches waiting
    // starts within ten seconds. No worker or provider is needed to end it.
    const dispatchWithWaitingStart = async (host = noHostedWorkers) => {
      const id = randomUUID();
      await personal.query(
        "INSERT INTO lux_records(owner,kind,id,data) VALUES($1,'agent',$2,$3)",
        [personal.owner, id, { id }],
      );
      await personal.query(
        `INSERT INTO lux_run_admissions(id,owner,agent_id,request,authority,agent_revision,reason,requested_at)
         VALUES(gen_random_uuid(),$1,$2,'{}','{}','legacy','{"kind":"hosted_capacity"}',now()-interval '1 year')`,
        [personal.owner, id],
      );
      await dispatch(host);
      assert.match(
        (await personal.get("agent", id)).queuedStartError!,
        /expired/,
      );
      await personal.query("DELETE FROM lux_records WHERE owner=$1 AND id=$2", [
        personal.owner,
        id,
      ]);
    };
    for (const hang of [false, true]) {
      directory.waitForMembership = hang
        ? () => new Promise<void>(() => {})
        : () => delay(300);
      const start = directory.clerkRequests;
      await dispatchWithWaitingStart();
      assert.equal(directory.clerkRequests - start, 3);
      assert.deepEqual(await schedules(), original);
    }

    // The same few companies must not use up the lookups in every batch.
    const first = new Set<string>();
    for (let tick = 0; tick < 120; tick++) {
      const captured = Date.now() + tick * 1000;
      await captureScheduleWaits(personal, captured);
      const rows = await queuedSchedules(captured);
      assert.equal(rows.length, 20);
      for (const { owner } of rows.slice(0, 3)) first.add(owner);
    }
    assert.deepEqual(first, new Set(owners));

    // All twenty schedules have spent their monthly allowance. None can start,
    // and moving them to next month needs no lookup.
    for (const { owner, data } of original)
      await new PostgresStore(owner).update("agent", data.id, {
        scheduledRuns: 2,
      });
    directory.waitForMembership = undefined;
    directory.membershipFailureAfter = undefined;
    const recovered = directory.clerkRequests;
    await dispatch(noHostedWorkers);
    assert.equal(directory.clerkRequests - recovered, 0);
    const advanced = await schedules();
    assert.equal(advanced.length, 20);
    for (const { data } of advanced) {
      assert.equal(data.scheduledRuns, 2);
      assert.equal(data.cronExpression, cronExpression);
      assert.ok(
        new Date(data.nextRunAt).toISOString().slice(0, 7) >
          data.scheduledMonth,
      );
    }

    // Give each company one run. Use synthetic workers so all twenty can
    // start without changing the five-run hosted limit or using real compute.
    for (const { owner, data } of advanced) {
      await new PostgresStore(owner).update("agent", data.id, {
        scheduledRuns: 1,
        nextRunAt: Date.now() - 1000,
      });
    }
    const runtime = {
      LUX_RUNTIME: "local",
      LUX_LOCAL_INSTANCE: `lux-local-${"a".repeat(16)}`,
      LUX_WORKER_IMAGE: `sha256:${"b".repeat(64)}`,
      LUX_WORKER_ORIGIN: "http://host.containers.internal:3100",
      LUX_WORKER_SECCOMP: "/offline/chromium.json",
      LUX_MAX_MACHINES: "20",
    };
    const previous = new Map(
      Object.keys(runtime).map((key) => [key, process.env[key]]),
    );
    const started = new Set<string>();
    const machine = (id: string) => ({
      id,
      name: "offline",
      state: "started",
      config: {},
    });
    const tick = () =>
      dispatchWithWaitingStart({
        ...noHostedWorkers,
        create: async (runId) => {
          assert.ok(!started.has(runId));
          started.add(runId);
          return machine(runId);
        },
        get: async (id) => (started.has(id) ? machine(id) : null),
      });
    const healthy = directory.clerkRequests;
    try {
      Object.assign(process.env, runtime);
      directory.clerkDelayMs = 100;
      await tick();
      // Both checks read membership and the user for every start.
      assert.equal(directory.clerkRequests - healthy, 80);
      assert.equal(started.size, 20);
      const completed = await schedules();
      assert.equal(completed.length, 20);
      for (const { owner, data } of completed) {
        const runs = await new PostgresStore(owner).list("run");
        assert.equal(runs.length, 1);
        assert.ok(started.has(runs[0]!.id));
        assert.equal(runs[0]!.startedBy, `service:${data.automationId}`);
        assert.equal(runs[0]!.source, "schedule");
        assert.equal(data.scheduledRuns, 2);
        assert.equal(data.skippedScheduledRuns, undefined);
        assert.ok(data.nextRunAt > data.lastScheduledRunAt);
      }

      // One company can use all twenty slots on distinct projects. Age any
      // outstanding schedules by one minute before the next dispatcher tick.
      const { owner, data } = completed[0]!;
      const store = new PostgresStore(owner);
      await changeAllowance(store, personal.owner, {
        concurrentRuns: 20,
        monthlyCents: 10000,
        applyToUserLimits: true,
        reason: "Run twenty independent schedules",
      });
      for (const ms of [200, 300]) {
        await clearSchedules();
        started.clear();
        due = Date.now() - 1000;
        const agents = new Set<string>();
        for (let i = 0; i < 20; i++)
          agents.add(await seedSchedule(store, data.automationId, i, 1));
        directory.clerkDelayMs = ms;
        const before = directory.clerkRequests;
        const start = Date.now();
        await tick();
        const first: number = started.size;
        const elapsed = Date.now() - start;
        const reads = directory.clerkRequests - before;
        for (const { data: agent } of await schedules()) {
          if (agent.scheduledRuns === 1) {
            assert.ok(agent.nextRunAt <= Date.now());
            await store.update("agent", agent.id, {
              nextRunAt: agent.nextRunAt - 60000,
            });
          }
        }
        if (first < 20) await tick();
        assert.equal(
          started.size,
          20,
          `${ms} ms: ${first} starts on the first tick, ${started.size} total`,
        );
        // Each start needs four 200 ms requests. One at a time, no more than
        // eleven starts fit in the nine seconds, so twelve show an overlap.
        if (ms === 200)
          assert.ok(
            first >= 12,
            `${first} starts, ${reads} directory requests in ${elapsed} ms at ${ms} ms per request`,
          );
        // At most one schedule can hit the deadline mid-check and retry.
        const requests = directory.clerkRequests - before;
        assert.ok(requests >= 80 && requests <= 84, `${requests} requests.`);
        const runs = await store.list("run");
        assert.equal(runs.length, 20);
        for (const run of runs) {
          assert.ok(started.has(run.id));
          assert.ok(agents.delete(run.agentId));
          assert.equal(run.startedBy, `service:${data.automationId}`);
          assert.equal(run.source, "schedule");
        }
        for (const { data: agent } of await schedules()) {
          assert.equal(agent.scheduledRuns, 2);
          assert.equal(agent.skippedScheduledRuns, undefined);
          assert.ok(agent.nextRunAt > agent.lastScheduledRunAt);
        }
      }

      // Revoke the administrator at admission for the second schedule.
      // No check or start may reuse the earlier grant.
      await clearSchedules();
      started.clear();
      directory.clerkDelayMs = 0;
      due = Date.now() - 1000;
      await seedSchedule(store, data.automationId, 0, 1);
      await seedSchedule(store, data.automationId, 1, 1);
      directory.membershipFailureAfter = 0;
      const outage = directory.clerkRequests;
      await tick();
      assert.equal(directory.clerkRequests - outage, 1);
      assert.equal(started.size, 0);
      directory.membershipFailureAfter = undefined;
      let checks = 0;
      directory.waitForMembership = async () => {
        if (++checks === 4) directory.membershipRole = "org:member";
      };
      await tick();
      assert.equal(checks, 4);
      assert.equal(started.size, 1);
      const denied = (await schedules()).filter(({ data }) => !data.nextRunAt);
      assert.equal(denied.length, 1);
      assert.match(denied[0]!.data.scheduleDisabledReason, /administrator/i);

      directory.membershipRole = "org:admin";
      directory.waitForMembership = undefined;
      const failures: string[] = [];
      await clearSchedules();
      for (const [ready, waiting] of [
        [37, 2],
        [38, 2],
        [39, 1],
        [40, 2],
      ] as const)
        await healthyCrons(ready, waiting, failures);
      await healthyCrons(20, 2, failures, true);
      await freshBranchCrons([], directory, "next", failures);
      await clearSchedules();
      for (const [i, company] of original.entries())
        await seedSchedule(
          new PostgresStore(company.owner),
          company.data.automationId,
          i,
          1,
        );
      for (const scenario of ["main", "next", "pair", "split"] as const)
        await freshBranchCrons(owners, directory, scenario, failures);
      for (const limit of ["workspace", "shared", "hosted", "project"] as const)
        for (const count of [1, 3, 5])
          await waitingCrons(owners, directory, count, failures, limit);
      console.log("Missed schedules", failures);
      assert.deepEqual(failures, []);

      // A directory outage can begin in the middle of a branch wait.
      // Recover once before the branch opens and once after it opens.
      const github = publicGithub({ "acme/shop": ["main", "next"] });
      const minute = 60000;
      due = Math.floor(Date.now() / minute) * minute - 90 * minute;
      let now = due;
      const clock = mock.method(Date, "now", () => now);
      try {
        for (const release of [4, 75]) {
          await clearSchedules();
          now = due;
          const create = async (branch?: string) => {
            const id = await seedSchedule(store, data.automationId, 0, 0);
            const agent = await store.get("agent", id);
            await store.update("project", agent.projectId, {
              origin: "https://github.com/acme/shop",
            });
            await store.update("agent", id, {
              execution: "openai_hosted",
              branch,
            });
            return id;
          };
          await startScheduled(store, await create("main"));
          const [blocker] = await store.active();
          const waiting = [await create("main"), await create()];
          for (const id of waiting) {
            await startScheduled(store, id);
            assert.equal(
              (await store.get("agent", id)).scheduleWaitingSince,
              due,
            );
          }
          // Fill a batch with 17 personal starts and three directory
          // checks. Neither the busy name nor the default can displace one.
          const ready: PostgresStore[] = [];
          if (release === 4) {
            await create("next");
            for (const company of original.slice(1, 3))
              await seedSchedule(
                new PostgresStore(company.owner),
                company.data.automationId,
                0,
                1,
              );
            for (let i = 0; i < 17; i++) {
              const account = new PostgresStore(`clerk:${randomUUID()}`);
              await personalCron(account, due, false);
              ready.push(account);
              owners.push(account.owner);
            }
          }
          const batch = async (tick: number, down: boolean) => {
            now = due + tick * minute;
            directory.membershipFailureAfter = down ? 0 : undefined;
            const before = directory.clerkRequests;
            await scheduleTick();
            assert.ok(directory.clerkRequests > before);
          };
          await batch(1, true);
          for (const account of ready)
            assert.equal((await account.active()).length, 1);
          const finish = async (id: string) => {
            const run = await store.update("run", id, {
              state: "completed",
              completedAt: new Date().toISOString(),
            });
            await settleReservation(store, id, run.sessionAttempt!);
          };
          if (release === 75) await batch(70, false);
          now = due + release * minute;
          await finish(blocker!.id);
          if (release === 4) await batch(5, true);
          directory.membershipFailureAfter = undefined;
          for (const id of waiting)
            assert.equal(
              (await store.get("agent", id)).scheduleWaitingSince,
              due,
            );
          for (const [i, id] of waiting.entries()) {
            await batch(76 + i, false);
            const runs = await store.active();
            assert.deepEqual(
              runs.map((r) => r.agentId),
              [id],
            );
            assert.equal(
              (await store.get("agent", id)).skippedScheduledRuns,
              undefined,
            );
            await finish(runs[0]!.id);
          }
        }
      } finally {
        clock.mock.restore();
        github.restore();
      }
    } finally {
      directory.clerkDelayMs = 0;
      directory.membershipRole = "org:admin";
      for (const [key, value] of previous) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  } finally {
    directory.waitForMembership = undefined;
    directory.membershipFailureAfter = undefined;
    await clearSchedules();
    await personal.query(
      "DELETE FROM lux_workspace_members WHERE owner=ANY($1)",
      [owners],
    );
  }
}

// These schedules have never been checked. Each needs one check before it has
// the longer wait for its branch.
async function freshBranchCrons(
  companies: string[],
  directory: ReturnType<typeof nativeIdentityFixture>["state"],
  scenario: "main" | "next" | "pair" | "split",
  failures: string[],
) {
  const minute = 60000;
  const due = Math.floor(Date.now() / minute) * minute - 15 * minute;
  const store = new PostgresStore(`clerk:z${randomUUID()}`);
  const owners = [store.owner];
  const github = publicGithub({ "acme/shop": ["main", "next"] });
  let now = due;
  const clock = mock.method(Date, "now", () => now);
  try {
    const create = async (branch?: string) => {
      const { id } = await personalCron(store, due, false);
      const agent = await store.get("agent", id);
      await store.update("project", agent.projectId, {
        origin: "https://github.com/acme/shop",
      });
      await store.update("agent", id, { execution: "openai_hosted", branch });
      return id;
    };
    const ids: string[] = [];
    if (scenario === "split") {
      // The default branch may turn out to be the other one.
      const other = new PostgresStore(`clerk:a${randomUUID()}`);
      owners.push(other.owner);
      await personalCron(other, due, false);
      ids.push(await create(), await create("next"));
    } else if (scenario === "pair") {
      ids.push(await create("main"), await create("main"));
    } else {
      await startScheduled(store, await create(scenario));
      ids.push(await create(scenario === "main" ? "main" : undefined));
    }
    if (companies.length)
      await store.query(
        "UPDATE lux_records SET data=data||jsonb_build_object('nextRunAt',$2::bigint) WHERE kind='agent' AND owner=ANY($1)",
        [companies, due],
      );
    else
      for (let i = 0; i < 40; i++) {
        const ready = new PostgresStore(`clerk:${randomUUID()}`);
        owners.push(ready.owner);
        await personalCron(ready, due, false);
      }
    const firstChecks = new Map<string, number>();
    for (let tick = 0; tick < 6; tick++) {
      now = due + tick * minute + 5000;
      const down = companies.length > 0;
      directory.membershipFailureAfter = down ? 0 : undefined;
      const same = scenario === "main" || scenario === "pair";
      if (tick === 4 && same) {
        const [first] = await store.active();
        assert.ok(first);
        await store.update("run", first.id, { state: "completed" });
        await settleReservation(store, first.id, first.sessionAttempt!);
      }
      const before = directory.clerkRequests;
      const rows = await scheduleTick();
      assert.ok(rows.length <= 25);
      for (const { id } of rows)
        if (!firstChecks.has(id)) firstChecks.set(id, tick);
      if (down) assert.equal(directory.clerkRequests - before, 3);
      if (!companies.length && tick < 2) {
        const runs = await store.query(
          "SELECT count(*)::int AS n FROM lux_records WHERE kind='run' AND owner=ANY($1)",
          [owners.slice(1)],
        );
        assert.equal(runs.rows[0].n, (tick + 1) * 20);
      }
      if (tick === 1 && same) {
        const last = await store.get("agent", ids.at(-1)!);
        if (last.scheduleWaitingSince !== due)
          failures.push(`${scenario} did not enter its branch wait`);
      }
    }
    for (const id of ids) {
      const saved = await store.get("agent", id);
      const first = firstChecks.get(id);
      if (
        first === undefined ||
        first > 1 ||
        saved.skippedScheduledRuns ||
        saved.scheduledRunsTotal !== 1
      )
        failures.push(
          `${companies.length} companies, ${scenario}, first tick ${first}, ${saved.lastScheduleSkipReason ?? "no skip"}, ${saved.scheduledRunsTotal ?? 0} starts`,
        );
    }
  } finally {
    clock.mock.restore();
    github.restore();
    directory.membershipFailureAfter = undefined;
    await store.query("DELETE FROM lux_jobs WHERE owner=ANY($1)", [owners]);
    await store.query("DELETE FROM lux_reservations WHERE owner=ANY($1)", [
      owners,
    ]);
    await store.query("DELETE FROM lux_records WHERE owner=ANY($1)", [owners]);
  }
}

// Wait for a slot through a directory outage that fills every turn.
async function waitingCrons(
  companies: string[],
  directory: ReturnType<typeof nativeIdentityFixture>["state"],
  count: number,
  failures: string[],
  limit: "workspace" | "shared" | "hosted" | "project",
) {
  const shared = limit === "shared";
  // Replay complete minutes in the past so PostgreSQL also sees each retry
  // as due. The next daily occurrence stays in the future.
  const minute = 60000;
  const due = (Math.floor(Date.now() / minute) - 40) * minute;
  const crons: {
    store: PostgresStore;
    id: string;
    release?: string;
    open: number;
  }[] = [];
  const blockers: { store: PostgresStore; id: string }[] = [];
  if (limit === "hosted") {
    for (let i = 0; i < 5; i++) {
      const store = new PostgresStore(`clerk:${randomUUID()}`);
      const { id } = await personalCron(store, Date.now() - 1000, false);
      await store.update("agent", id, {
        execution: "openai_hosted",
        maxCostCents: 1,
      });
      await startScheduled(store, id);
      const [run] = await store.active();
      assert.equal(run!.execution, "openai_hosted");
      blockers.push({ store, id: run!.id });
    }
    assert.equal(await hostedRunCount(blockers[0]!.store), 5);
  }
  const common = new PostgresStore(`clerk:${randomUUID()}`);
  for (let i = 0; i < count; i++) {
    const store = shared ? common : new PostgresStore(`clerk:${randomUUID()}`);
    const { id, release } = await personalCron(
      store,
      due,
      limit === "workspace" || (shared && i === 0),
    );
    if (limit === "hosted")
      await store.update("agent", id, { execution: "openai_hosted" });
    if (limit === "project") blockers.push(await fillProject(store, id));
    crons.push({ store, id, release, open: 12 + (shared ? i : 0) });
  }
  const end = crons.at(-1)!.open + 1;
  const db = crons[0]!.store;
  await db.query(
    "UPDATE lux_records SET data=data||jsonb_build_object('nextRunAt',$2::bigint) WHERE kind='agent' AND owner=ANY($1)",
    [companies, due],
  );
  let now = due;
  const clock = mock.method(Date, "now", () => now);
  directory.membershipFailureAfter = 0;
  try {
    for (let tick = 0; tick <= end; tick++) {
      now = due + tick * minute + 5000;
      if (tick === 12 && blockers.length) {
        for (const { store, id } of blockers.slice(0, count)) {
          const run = await store.update("run", id, {
            state: "completed",
            completedAt: new Date().toISOString(),
          });
          const jobs = await store.query(
            "UPDATE lux_jobs SET state='retired' WHERE owner=$1 AND run_id=$2 RETURNING attempt_id",
            [store.owner, id],
          );
          await settleReservation(
            store,
            id,
            run.sessionAttempt ?? jobs.rows[0]!.attempt_id,
          );
        }
      } else if (tick === 12)
        await db.query("DELETE FROM lux_jobs WHERE run_id=ANY($1)", [
          crons.map((c) => c.release),
        ]);
      if (shared && tick > 12) {
        const [run] = await common.active();
        if (run) {
          await common.update("run", run.id, { state: "completed" });
          await db.query("DELETE FROM lux_jobs WHERE run_id=$1", [run.id]);
        }
      }
      const before = directory.clerkRequests;
      const rows = await scheduleTick();
      assert.ok(rows.length <= 25);
      assert.equal(directory.clerkRequests - before, 3);
      for (const { store, id, open } of crons) {
        const saved = await store.get("agent", id);
        const starts = saved.scheduledRunsTotal ?? 0;
        // The companies can take one batch of turns first.
        if (tick < open) assert.equal(starts, 0);
        else if (tick > open && starts !== 1)
          failures.push(
            `${count} waiting for ${limit}: ${starts} starts at ${tick}, ${saved.lastScheduleSkipReason ?? saved.scheduleDisabledReason ?? "no skip"}`,
          );
        assert.equal(saved.skippedScheduledRuns, undefined);
      }
    }
  } finally {
    clock.mock.restore();
    directory.membershipFailureAfter = undefined;
    const owners = [...crons, ...blockers].map((c) => c.store.owner);
    for (const table of ["lux_jobs", "lux_reservations", "lux_records"])
      await db.query(`DELETE FROM ${table} WHERE owner=ANY($1)`, [owners]);
  }
}

async function personalCron(store: PostgresStore, due: number, fill: boolean) {
  const time = new Date(due);
  const project = await store.insert(
    "project",
    projectSchema.parse({ origin: `https://p${randomUUID()}.example.test` }),
  );
  const { id } = await store.insert("agent", {
    ...agentSchema.parse({
      projectId: project.id,
      execution: "local_worker",
      maxCostCents: 5,
      schedulePaymentMethod: "customer_key",
      cronExpression: `${time.getUTCMinutes()} ${time.getUTCHours()} * * *`,
    }),
    nextRunAt: due,
  });
  await store.query(
    "INSERT INTO lux_openai_keys(owner,value,validated) VALUES($1,$2,true) ON CONFLICT DO NOTHING",
    [store.owner, seal("offline", `${store.owner}:openai`)],
  );
  if (!fill) return { id };
  const slots = await store.query(
    `INSERT INTO lux_jobs(owner,run_id,token_hash,token_box,attempt_id,expires_at)
     SELECT $1,gen_random_uuid(),'offline','offline',gen_random_uuid(),now()+interval '1 hour'
     FROM generate_series(1,2) RETURNING run_id`,
    [store.owner],
  );
  return { id, release: slots.rows[0]!.run_id };
}

async function fillProject(store: PostgresStore, id: string) {
  const target = await store.get("agent", id);
  await store.query(
    "INSERT INTO lux_project_limits(owner,project_id,concurrent_runs) VALUES($1,$2,1)",
    [store.owner, target.projectId],
  );
  const other = await store.insert("agent", {
    ...agentSchema.parse({
      ...target,
      role: "independent",
      maxCostCents: 1,
    }),
    nextRunAt: Date.now() - 1000,
  });
  await startScheduled(store, other.id);
  assert.equal(Number(await activeRunCount(store)), 1);
  const [run] = await store.active();
  return { store, id: run!.id };
}

async function healthyCrons(
  ready: number,
  waiting: number,
  failures: string[],
  freshProject = false,
) {
  const minute = 60000;
  // Full projects and retries must not displace any of the twenty ready
  // schedules on the first tick.
  const due = (Math.floor(Date.now() / minute) - 10) * minute;
  const owners: string[] = [];
  const waits: string[] = [];
  const blockers: string[] = [];
  for (let i = 0; i < ready + waiting; i++) {
    const full = i >= ready;
    const store = new PostgresStore(
      `clerk:${freshProject && full ? "a" : "z"}${randomUUID()}`,
    );
    owners.push(store.owner);
    const retry = full && !freshProject;
    const { id } = await personalCron(store, retry ? due - minute : due, retry);
    if (full) waits.push(id);
    if (full && freshProject) blockers.push((await fillProject(store, id)).id);
    if (retry) {
      await store.update("agent", id, {
        scheduleWaitingSince: due - minute,
        nextRunAt: due - 30000,
      });
    }
  }
  const db = new PostgresStore(owners[0]!);
  let now = due + 5000;
  const clock = mock.method(Date, "now", () => now);
  try {
    const starts: number[] = [];
    for (let tick = 0; tick < 3; tick++) {
      now = due + tick * minute + 5000;
      await scheduleTick();
      const runs = await db.query(
        "SELECT data FROM lux_records WHERE kind='run' AND owner=ANY($1)",
        [owners],
      );
      assert.ok(runs.rows.every((r) => !waits.includes(r.data.agentId)));
      starts.push(
        runs.rows.filter((r) => !blockers.includes(r.data.id)).length,
      );
    }
    const agents = await db.query(
      "SELECT data FROM lux_records WHERE kind='agent' AND owner=ANY($1)",
      [owners],
    );
    const missed = agents.rows.filter(
      (r) => r.data.skippedScheduledRuns,
    ).length;
    const summary = `${ready}+${waiting}: starts ${starts.join("/")}, ${missed} skipped`;
    console.log(summary);
    if (
      starts[0] !== 20 ||
      starts[1] !== ready ||
      starts[2] !== ready ||
      missed
    )
      failures.push(summary);
  } finally {
    clock.mock.restore();
    await db.query("DELETE FROM lux_jobs WHERE owner=ANY($1)", [owners]);
    await db.query("DELETE FROM lux_reservations WHERE owner=ANY($1)", [
      owners,
    ]);
    await db.query("DELETE FROM lux_records WHERE owner=ANY($1)", [owners]);
  }
}
