import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mock } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import {
  changeAllowance,
  settleReservation,
} from "../src/account-allowances.ts";
import {
  AutomationLookupError,
  runScheduleBatch,
  withAutomationDispatch,
} from "../src/automation-grants.ts";
import { dispatch, dueSchedules } from "../src/dispatch.ts";
import { agentSchema, projectSchema } from "../src/domain.ts";
import {
  activeRunCount,
  enqueueScheduled,
  hostedRunCount,
} from "../src/hosted-runs.ts";
import { PostgresStore } from "../src/postgres.ts";
import { seal } from "../src/secrets.ts";
import { noHostedWorkers } from "../src/worker-host.ts";
import type { nativeIdentityFixture } from "./enterprise-identity.ts";
import { publicGithub } from "./public-github.ts";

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
    const { owner } = store;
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
    // Offline setup has no signed-in administrator, so it selects the account
    // in the stored record. The grant below is what the schedule checks.
    await store.query(
      "UPDATE lux_records SET data=data||jsonb_build_object('automationId',$3::text) WHERE owner=$1 AND kind='agent' AND id=$2",
      [owner, id, automationId],
    );
    await personal.query(
      "INSERT INTO lux_automation_grants(owner,agent_id,service_account_id,actor) VALUES($1,$2,$3,$4)",
      [owner, id, automationId, personal.owner],
    );
    return id;
  };
  for (const [index, owner] of owners.entries()) {
    const store = new PostgresStore(owner);
    const automationId = randomUUID();
    await personal.query(
      "INSERT INTO lux_workspaces(owner,name,owner_actor) VALUES($1,'Offline','clerk:user_batch')",
      [owner],
    );
    await personal.query(
      "INSERT INTO lux_workspace_members(id,owner,actor,role) VALUES(gen_random_uuid(),$1,$2,'admin')",
      [owner, personal.owner],
    );
    await personal.query(
      "INSERT INTO lux_workspace_sso(owner,organization_id,connection_id,revision,required_since) VALUES($1,$2,$3,gen_random_uuid(),now())",
      [owner, `org_fixture${index}`, `ent_fixture${index}`],
    );
    await personal.query(
      "INSERT INTO lux_workspace_directory(owner,enabled,roles,revision) VALUES($1,true,$2,gen_random_uuid())",
      [owner, { "org:admin": "admin" }],
    );
    await personal.query(
      "INSERT INTO lux_workspace_service_accounts(id,owner,name,role,created_by) VALUES($1,$2,'Checks','operator',$3)",
      [automationId, owner, personal.owner],
    );
    await store.query(
      "INSERT INTO lux_openai_keys(owner,value,validated) VALUES($1,$2,true)",
      [owner, seal("offline", `${owner}:openai`)],
    );
    await seedSchedule(store, automationId, index, 2);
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
    // Replay the serial schedule loop with only per-company failure tracking.
    directory.membershipFailureAfter = 0;
    directory.waitForMembership = () => delay(30);
    const before = directory.clerkRequests;
    await withAutomationDispatch(async () => {
      for (const row of await dueSchedules(0))
        await assert.rejects(
          enqueueScheduled(new PostgresStore(row.owner), row.id),
          { status: 503 },
        );
    });
    assert.equal(directory.clerkRequests - before, 20);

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

    // Two full batches must not always spend the budget on the same prefix.
    await personal.query(
      "INSERT INTO lux_records(owner,kind,id,data) SELECT owner,kind,gen_random_uuid(),data FROM lux_records WHERE owner=ANY($1) AND kind='agent'",
      [owners],
    );
    const first = new Set<string>();
    const served = new Map<string, Set<string>>();
    for (let tick = 0; tick < 20; tick++) {
      const rows = await dueSchedules(tick);
      assert.equal(rows.length, 20);
      first.add(rows[0]!.owner);
      if (tick >= 2) continue;
      for (const { owner, id } of rows) {
        const ids = served.get(owner) ?? new Set<string>();
        ids.add(id);
        served.set(owner, ids);
      }
    }
    assert.deepEqual(first, new Set(owners));
    for (const owner of owners) assert.equal(served.get(owner)?.size, 2);
    await personal.query(
      "DELETE FROM lux_records WHERE owner=ANY($1) AND kind='agent' AND id<>(data->>'id')::uuid",
      [owners],
    );

    // Successful lookups are still required after recovery. All twenty
    // schedules have spent their monthly allowance, so none can start.
    directory.waitForMembership = undefined;
    directory.membershipFailureAfter = undefined;
    const recovered = directory.clerkRequests;
    await dispatch(noHostedWorkers);
    assert.equal(directory.clerkRequests - recovered, 40);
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
      for (const count of [20, 10]) {
        await clearSchedules();
        for (const [i, company] of original.slice(0, count).entries()) {
          for (let j = 0; j < 20 / count; j++)
            await seedSchedule(
              new PostgresStore(company.owner),
              company.data.automationId,
              i * 2 + j,
              2,
            );
        }
        if (count === 20)
          for (const scenario of ["main", "next", "pair", "split"] as const)
            await freshBranchCrons(owners, directory, scenario, failures);
        for (let start = 0; start < 20; start++)
          await waitingCrons(
            owners,
            directory,
            count === 20 ? 1 : 3,
            start,
            failures,
          );
        if (count === 20) {
          for (const start of [0, 1, 7, 13, 19]) {
            for (const n of [1, 3, 5])
              await waitingCrons(
                owners,
                directory,
                n,
                start,
                failures,
                "hosted",
              );
            await waitingCrons(
              owners,
              directory,
              3,
              start,
              failures,
              "project",
            );
          }
          // Put twenty more directory checks ahead of the personal waits.
          // Each company already has one schedule for a one-slot project.
          const competitors: string[] = [];
          for (const [i, company] of (await schedules()).entries()) {
            const store = new PostgresStore(company.owner);
            const id = await seedSchedule(
              store,
              company.data.automationId,
              100 + i,
              2,
            );
            competitors.push(id);
            await store.update("agent", id, {
              projectId: company.data.projectId,
            });
            await store.query(
              "INSERT INTO lux_project_limits(owner,project_id,concurrent_runs) VALUES($1,$2,1)",
              [store.owner, company.data.projectId],
            );
          }
          await waitingCrons(
            owners,
            directory,
            3,
            0,
            failures,
            "hosted",
            "project",
          );
          // Now all twenty older alternatives also need a hosted slot.
          await personal.query(
            `UPDATE lux_records SET data=data||'{"execution":"openai_hosted"}'
             WHERE kind='agent' AND id=ANY($1)`,
            [competitors],
          );
          await waitingCrons(
            owners,
            directory,
            3,
            1,
            failures,
            "hosted",
            "hosted",
          );
          // After two extra checks at recovery, 18 competitors and three
          // personal waits remain. Rotate the omitted row across all three
          // personal owners and one company, keeping the same start mod 20.
          for (const [offset, order] of [
            [41, "abc"],
            [61, "cba"],
            [81, "acb"],
            [21, "abc"],
          ] as const)
            await waitingCrons(
              owners,
              directory,
              3,
              1,
              failures,
              "hosted",
              "hosted",
              { offset, order },
            );
        }
      }
      for (let start = 0; start < 5; start++) {
        await waitingCrons(owners, directory, 3, start, failures, "shared");
        await waitingCrons(owners, directory, 5, start, failures);
      }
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
          await enqueueScheduled(store, await create("main"));
          const [blocker] = await store.active();
          const waiting = [await create("main"), await create()];
          for (const id of waiting) {
            await enqueueScheduled(store, id);
            assert.equal(
              (await store.get("agent", id)).scheduleWaitingSince,
              due,
            );
          }
          // Fill a batch with 17 personal starts and three directory
          // checks. Neither the busy name nor the default can displace one.
          const ready: PostgresStore[] = [];
          const next = release === 4 ? await create("next") : undefined;
          if (release === 4) {
            for (const company of original.slice(1, 3))
              await seedSchedule(
                new PostgresStore(company.owner),
                company.data.automationId,
                0,
                2,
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
            const rows = await dueSchedules(tick);
            if (tick === 1 && ready.length) {
              assert.equal(rows.filter((r) => !r.standby).length, 20);
              assert.equal(rows.find((r) => r.id === next)?.defer, false);
              assert.ok(
                !rows.some((r) => !r.standby && waiting.includes(r.id)),
              );
            }
            await withAutomationDispatch(() =>
              runScheduleBatch(rows, now + 9000, async (row) => {
                const attempt = enqueueScheduled(
                  new PostgresStore(row.owner),
                  row.id,
                  row.defer,
                );
                if (down && row.directory)
                  await assert.rejects(attempt, AutomationLookupError);
                else await attempt;
              }),
            );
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
          // A renewal outside the main batch cannot admit the run or
          // turn a long branch wait into an expired capacity wait.
          directory.membershipFailureAfter = undefined;
          now = due + 75 * minute;
          await enqueueScheduled(store, waiting[0]!, true);
          assert.equal((await store.active()).length, 0);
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

// These schedules have never been checked. They have no branch wait yet
// to protect them from the two-minute cutoff.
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
      // With one personal schedule ahead of this pair, rotation 16
      // omits both branches, then reaches only the first one.
      const other = new PostgresStore(`clerk:a${randomUUID()}`);
      owners.push(other.owner);
      await personalCron(other, due, false);
      ids.push(await create(), await create("next"));
    } else if (scenario === "pair") {
      ids.push(await create("main"), await create("main"));
    } else {
      await enqueueScheduled(store, await create(scenario));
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
      const down = companies.length > 0 && tick < 3;
      directory.membershipFailureAfter = down ? 0 : undefined;
      const same = scenario === "main" || scenario === "pair";
      if (tick === 4 && same) {
        const [first] = await store.active();
        assert.ok(first);
        await store.update("run", first.id, { state: "completed" });
        await settleReservation(store, first.id, first.sessionAttempt!);
      }
      const rows = await dueSchedules(scenario === "split" ? 16 + tick : tick);
      let checked = 0;
      const before = directory.clerkRequests;
      await withAutomationDispatch(() =>
        runScheduleBatch(rows, now + 9000, async (row) => {
          checked++;
          if (row.standby) assert.ok(row.defer);
          if (!firstChecks.has(row.id)) firstChecks.set(row.id, tick);
          const attempt = enqueueScheduled(
            new PostgresStore(row.owner),
            row.id,
            row.defer,
          );
          if (down && companies.includes(row.owner))
            await assert.rejects(attempt, AutomationLookupError);
          else await attempt;
        }),
      );
      assert.ok(checked <= 22);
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

async function waitingCrons(
  companies: string[],
  directory: ReturnType<typeof nativeIdentityFixture>["state"],
  count: number,
  start: number,
  failures: string[],
  limit: "workspace" | "shared" | "hosted" | "project" = "workspace",
  competitors?: "project" | "hosted",
  replay?: { offset: number; order: string },
) {
  const shared = limit === "shared";
  const label = competitors
    ? `${limit} with 20 ${competitors} competitors`
    : limit;
  // Replay complete minutes in the past so PostgreSQL also sees each retry
  // as due. The next daily occurrence stays in the future.
  const minute = 60000;
  const first = replay
    ? Math.floor((Date.now() / minute - 120) / 420) * 420 + replay.offset
    : Math.floor(Date.now() / minute / 20) * 20 - 40 + start;
  const trace =
    limit === "hosted" && count === 3 && (start === 1 || competitors);
  const scenario = `${label} start=${start} phase=${first % 21} order=${replay?.order ?? "random"}`;
  const due = first * minute;
  const crons = [];
  const blockers: { store: PostgresStore; id: string }[] = [];
  if (limit === "hosted") {
    for (let i = 0; i < 5; i++) {
      const store = new PostgresStore(`clerk:${randomUUID()}`);
      const { id } = await personalCron(store, Date.now() - 1000, false);
      await store.update("agent", id, {
        execution: "openai_hosted",
        maxCostCents: 1,
      });
      await enqueueScheduled(store, id);
      const [run] = await store.active();
      assert.equal(run!.execution, "openai_hosted");
      blockers.push({ store, id: run!.id });
    }
    assert.equal(await hostedRunCount(blockers[0]!.store), 5);
  }
  const common = new PostgresStore(`clerk:${randomUUID()}`);
  for (let i = 0; i < count; i++) {
    const owner = replay
      ? `recovery${replay.offset}_${replay.order[i]}`
      : randomUUID();
    const store = shared ? common : new PostgresStore(`clerk:${owner}`);
    const { id, release } = await personalCron(
      store,
      due,
      limit === "workspace" || (shared && i === 0),
    );
    if (limit === "hosted") {
      await store.update("agent", id, { execution: "openai_hosted" });
      assert.equal(Number(await activeRunCount(store)), 0);
    }
    if (limit === "project") blockers.push(await fillProject(store, id));
    crons.push({
      store,
      id,
      release,
      last: -1,
      next: due,
      gap: 0,
      open: 12 + (shared ? i : 0),
    });
  }
  const end = crons.at(-1)!.open + 1;
  const db = crons[0]!.store;
  await db.query(
    "UPDATE lux_records SET data=data||jsonb_build_object('nextRunAt',$2::bigint) WHERE kind='agent' AND owner=ANY($1)",
    [companies, due],
  );
  let now = due;
  const clock = mock.method(Date, "now", () => now);
  try {
    for (let tick = 0; tick <= end; tick++) {
      now = due + tick * minute + 5000;
      directory.membershipFailureAfter = tick < 3 ? 0 : undefined;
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
        if (limit === "hosted")
          assert.equal(await hostedRunCount(db), 5 - count);
      } else if (tick === 12)
        await db.query("DELETE FROM lux_jobs WHERE run_id=ANY($1)", [
          crons.map((c) => c.release),
        ]);
      if (shared && tick > 12 && tick < end) {
        const [run] = await common.active();
        if (run) {
          await common.update("run", run.id, { state: "completed" });
          await db.query("DELETE FROM lux_jobs WHERE run_id=$1", [run.id]);
        }
      }
      const occupied = trace ? await hostedRunCount(db) : undefined;
      const started = performance.now();
      const rows = await dueSchedules(first + tick);
      const checked = new Set<string>();
      assert.ok(rows.filter((row) => !row.standby).length <= 20);
      if (tick === 0) {
        const expired: string[] = [];
        await runScheduleBatch(rows, now, async (row) => {
          expired.push(row.id);
        });
        assert.equal(expired.length, 20);
      }
      const before = directory.clerkRequests;
      await withAutomationDispatch(() =>
        runScheduleBatch(rows, now + 9000, async (row) => {
          assert.ok(!checked.has(row.id));
          checked.add(row.id);
          if (row.standby) assert.ok(row.defer);
          const attempt = enqueueScheduled(
            new PostgresStore(row.owner),
            row.id,
            row.defer,
          );
          if (tick < 3 && companies.includes(row.owner))
            await assert.rejects(attempt, AutomationLookupError);
          else await attempt;
        }),
      );
      assert.ok(checked.size <= 22);
      if (tick < 3) {
        assert.equal(checked.size, 20);
        assert.equal(directory.clerkRequests - before, 3);
      }
      if (start === 0 && tick <= 4)
        console.log(
          `outage limit=${label} count=${count} shared=${shared} tick=${tick} checked=${checked.size} reads=${directory.clerkRequests - before} ms=${Math.round(performance.now() - started)}`,
        );
      const personal = [];
      for (const cron of crons) {
        if (tick <= cron.open) {
          cron.gap = Math.max(cron.gap, tick - cron.last);
          if (checked.has(cron.id)) cron.last = tick;
        }
        const saved = await cron.store.get("agent", cron.id);
        if (trace) {
          const row = rows.find((r) => r.id === cron.id);
          personal.push({
            selected: !row ? "out" : row.standby ? "standby" : "primary",
            defer: row?.defer,
            checked: checked.has(cron.id),
            retryAgeSec: (now - cron.next) / 1000,
            sinceSec:
              saved.scheduleWaitingSince &&
              (saved.scheduleWaitingSince - due) / 1000,
            nextSec: saved.nextRunAt && (saved.nextRunAt - due) / 1000,
            starts: saved.scheduledRunsTotal ?? 0,
            skips: saved.skippedScheduledRuns ?? 0,
          });
        }
        cron.next = saved.nextRunAt ?? Infinity;
        if (tick < cron.open) {
          assert.equal(saved.scheduledRunsTotal, undefined);
          if (cron.last >= 0 && !saved.skippedScheduledRuns) {
            assert.equal(saved.scheduleWaitingSince, due);
            assert.equal(saved.nextRunAt, due + cron.last * minute + 35000);
          }
        } else if (tick === end) {
          const runs = (await cron.store.list("run")).filter(
            (run) => run.agentId === cron.id,
          );
          if (
            cron.gap > 2 ||
            cron.last !== cron.open ||
            runs.length !== 1 ||
            saved.skippedScheduledRuns
          )
            failures.push(
              `${scenario} ${count} cron(s): gap ${cron.gap}, last ${cron.last}, ${runs.length} starts, ${saved.lastScheduleSkipReason ?? saved.scheduleDisabledReason ?? "no skip"}`,
            );
          else {
            assert.equal(runs[0]!.agentId, cron.id);
            assert.equal(runs[0]!.billing?.mode, "customer_key");
            assert.equal(
              saved.lastScheduledRunAt,
              due + cron.open * minute + 5000,
            );
            assert.equal(saved.scheduleWaitingSince, undefined);
            assert.equal(saved.scheduledRunsTotal, 1);
          }
        }
      }
      if (trace)
        console.log(
          "recovery",
          JSON.stringify({
            scenario,
            tick,
            occupied,
            checked: checked.size,
            extraCandidates: rows.filter((r) => r.standby).length,
            directoryChecks: rows.filter(
              (r) => r.directory && checked.has(r.id),
            ).length,
            reads: directory.clerkRequests - before,
            elapsedMs: Math.round(performance.now() - started),
            personal,
          }),
        );
    }
  } finally {
    clock.mock.restore();
    const owners = [...crons, ...blockers].map((c) => c.store.owner);
    await db.query("DELETE FROM lux_jobs WHERE owner=ANY($1)", [owners]);
    await db.query("DELETE FROM lux_reservations WHERE owner=ANY($1)", [
      owners,
    ]);
    await db.query("DELETE FROM lux_records WHERE owner=ANY($1)", [owners]);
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
  await enqueueScheduled(store, other.id);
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
  // Start the full projects at the front of the rotation. They must
  // not displace any of the twenty ready schedules on the first tick.
  const first = freshProject
    ? Math.floor(Date.now() / minute / 22) * 22 - 22
    : Math.floor(Date.now() / minute) - 10;
  const due = first * minute;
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
      const started = performance.now();
      const rows = await dueSchedules(first + tick);
      let checked = 0;
      assert.ok(rows.filter((row) => !row.standby).length <= 20);
      await withAutomationDispatch(() =>
        runScheduleBatch(rows, now + 9000, (row) => {
          checked++;
          if (row.standby) assert.ok(row.defer && waits.includes(row.id));
          return enqueueScheduled(
            new PostgresStore(row.owner),
            row.id,
            row.defer,
          );
        }),
      );
      console.log(
        `healthy ${ready}+${waiting} tick=${tick} checked=${checked} ms=${Math.round(performance.now() - started)}`,
      );
      assert.ok(checked <= 22);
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
