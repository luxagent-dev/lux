// Count admitted runs separately from saved investigations and waiting starts.
// Only local Git and model metadata are available. No worker starts.
import { clerkAccountReply } from "./clerk-accounts.ts";
import { ClerkAPIResponseError } from "@clerk/backend/errors";
import { identityDirectory } from "../src/identity.ts";
import { settleReservation } from "../src/account-allowances.ts";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import {
  AutomationLookupError,
  runScheduleBatch,
  withAutomationDispatch,
} from "../src/automation-grants.ts";
import { dueSchedules } from "../src/dispatch.ts";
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
    // In test mode Clerk reads fetch on each call, after storage installs its guard.
    const storage = await enterpriseStorage(clerkAccountReply);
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
      return { user, store, create, start, release };
    }
    for (const [first, second] of [
      [undefined, "main"],
      ["main", undefined],
      [undefined, undefined],
      ["main", "main"],
      ["main", "next"],
      [undefined, "next"],
      ["next", undefined],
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
            const separate = first === "next" || second === "next";
            assert.equal(runs.length, separate ? 2 : 1);
            assert.equal((await store.list("agent")).length, 2);
            if (separate) return;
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
    const privateText =
      "private-project alice@example.test Bearer secret-value";
    const failure = new ClerkAPIResponseError(privateText, {
      status: 503,
      cause: new Error(privateText),
      data: [{ code: "unexpected_error", message: privateText }],
    });
    failure.stack = `Error: ${privateText}\n    at ${privateText}`;
    for (const [error, expected] of [
      [
        failure,
        {
          reason: "Clerk request failed",
          code: "unexpected_error",
          status: 503,
        },
      ],
      [new AutomationLookupError(), { reason: "Request failed", status: 503 }],
      [null, { reason: "Unexpected error", status: 500 }],
      [undefined, { reason: "Unexpected error", status: 500 }],
    ] as const)
      await t.test(
        `the final failure logs the same step and reason as retries (${error?.constructor.name ?? String(error)})`,
        async (t) => {
          const { store, create, start, release } = await workspace();
          t.after(release);
          const a = await create("main"),
            b = await create("main");
          assert.equal((await start(a)).status, 201);
          const queued = await start(b);
          assert.equal(queued.status, 202);
          await release();
          t.mock.method(
            await identityDirectory(),
            "requireActiveAccount",
            async () => {
              throw error;
            },
          );
          const lines: string[] = [];
          t.mock.method(console, "error", (line: string) => lines.push(line));
          for (let attempt = 1; attempt <= 4; attempt++) {
            await startQueuedRun(store, b);
            assert.equal(
              (await store.get("agent", b)).queuedStart?.reason,
              "retry",
            );
          }
          await startQueuedRun(store, b);
          const saved = await store.get("agent", b);
          assert.equal(saved.queuedStart, undefined);
          assert.match(saved.queuedStartError!, /after five attempts/);
          assert.equal((await store.list("run")).length, 1);
          const retries = lines.filter((line) =>
            line.includes("Run admission will retry"),
          );
          const final = lines.filter((line) =>
            line.includes("Run admission needs review."),
          );
          assert.equal(retries.length, 4);
          assert.equal(final.length, 1);
          for (const line of [...retries, ...final]) {
            assert.doesNotMatch(
              line,
              /private-project|alice@example|secret-value/,
            );
            assert.deepEqual(JSON.parse(line).error, {
              step: "check access",
              ...expected,
            });
          }
          assert.equal(JSON.parse(final[0]!).detail.requestId, queued.data.id);
        },
      );
    await t.test(
      "a new default changes the next run, never the one already admitted",
      async (t) => {
        const { store, create, start, release } = await workspace();
        t.after(release);
        const a = await create(),
          b = await create(),
          c = await create();
        assert.equal((await start(a)).status, 201);
        assert.equal((await start(b)).status, 202);
        branches.reverse();
        t.after(() => {
          branches.reverse();
        });
        await startQueuedRun(store, b);
        const active = await store.active();
        assert.deepEqual(
          active.map((run) => run.investigation?.branch).sort(),
          ["main", "next"],
        );
        assert.equal((await store.get("agent", b)).branch, undefined);
        await release();
        assert.equal((await start(c)).data.investigation.branch, "next");
        assert.equal((await start(await create("next"))).status, 202);
      },
    );
    await t.test(
      "a missing default holds only a possible conflict and the wait expires",
      async (t) => {
        const { store, create, start, release } = await workspace();
        t.after(release);
        const a = await create("main"),
          b = await create(),
          other = await create("next");
        github.down = true;
        t.after(() => {
          github.down = false;
        });
        assert.equal((await start(a)).status, 201);
        assert.equal((await start(b)).status, 202);
        assert.equal((await start(other)).status, 201);
        await store.query(
          "UPDATE lux_run_admissions SET requested_at=now()-interval '26 hours' WHERE owner=$1",
          [store.owner],
        );
        await startQueuedRun(store, b);
        const saved = await store.get("agent", b);
        assert.equal(saved.queuedStart, undefined);
        assert.match(saved.queuedStartError!, /did not finish in time/);
        assert.equal((await store.list("run")).length, 2);
      },
    );
    await t.test(
      "a worker can resolve an unknown branch after admission",
      async (t) => {
        const { store, create, start, release } = await workspace();
        t.after(release);
        const a = await create(),
          b = await create("next");
        github.down = true;
        const first = await start(a);
        github.down = false;
        assert.equal(first.status, 201);
        assert.equal(first.data.investigation, undefined);
        assert.equal((await start(b)).status, 202);
        await store.update("run", first.data.id, {
          investigation: {
            repository: "acme/shop",
            branch: "main",
            commit: "a".repeat(40),
          },
        });
        await startQueuedRun(store, b);
        assert.equal((await store.active()).length, 2);
      },
    );
    await t.test("a slow default lookup holds no admission lock", async (t) => {
      const { create, start, release } = await workspace();
      t.after(release);
      const a = await create(),
        b = await create("next");
      let notify!: () => void, resume!: () => void;
      const entered = new Promise<void>((resolve) => {
        notify = resolve;
      });
      const paused = new Promise<void>((resolve) => {
        resume = resolve;
      });
      const fetch = globalThis.fetch;
      t.mock.method(
        globalThis,
        "fetch",
        async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
          if (new URL(new Request(input, init).url).hostname === "github.com") {
            notify();
            await paused;
          }
          return fetch(input, init);
        },
      );
      const lookup = start(a);
      try {
        await Promise.race([
          entered,
          lookup.then(() => assert.fail("Expected a Git request")),
        ]);
        assert.equal((await start(b)).status, 201);
      } finally {
        resume();
        await lookup;
      }
      assert.equal((await lookup).status, 201);
    });
    for (const capacity of [false, true])
      await t.test(
        "a schedule starting first cannot consume a manual branch wait" +
          (capacity ? " after a capacity retry" : ""),
        async (t) => {
          const { store, create, start, release } = await workspace();
          t.after(release);
          const a = await create("main"),
            b = await create();
          await store.update("agent", b, {
            intervalMinutes: 1440,
            nextRunAt: Date.now() - 1,
          });
          const blocker = await start(a);
          assert.equal(blocker.status, 201);
          const request = await start(b);
          assert.equal(request.status, 202);
          assert.equal(request.data.reason, "scope");
          if (capacity) {
            await store.query(
              "INSERT INTO lux_project_limits(owner,project_id,concurrent_runs) VALUES($1,$2,1)",
              [store.owner, blocker.data.snapshot.agent.projectId],
            );
            await startQueuedRun(store, b);
            assert.equal(
              (await store.get("agent", b)).queuedStart?.reason,
              "project_capacity",
            );
            await store.query("DELETE FROM lux_project_limits WHERE owner=$1", [
              store.owner,
            ]);
          }
          await release();
          await enqueueScheduled(store, b);
          assert.equal((await store.active())[0]?.scheduled, true);
          await startQueuedRun(store, b);
          assert.equal(
            (await store.get("agent", b)).queuedStart?.id,
            request.data.id,
          );
          await release();
          await startQueuedRun(store, b);
          assert.equal((await store.active())[0]?.scheduled, false);
          assert.equal((await store.list("run")).length, 3);
        },
      );
    await t.test(
      "a capacity wait alone cannot start another run after the agent gets busy",
      async (t) => {
        const { store, create, start, release } = await workspace();
        t.after(release);
        const a = await create("next"),
          b = await create("main");
        await store.update("agent", b, {
          intervalMinutes: 1440,
          nextRunAt: Date.now() - 1,
        });
        const blocker = await start(a);
        assert.equal(blocker.status, 201);
        await store.query(
          "INSERT INTO lux_project_limits(owner,project_id,concurrent_runs) VALUES($1,$2,1)",
          [store.owner, blocker.data.snapshot.agent.projectId],
        );
        const request = await start(b);
        assert.equal(request.status, 202);
        assert.equal(request.data.reason, "project_capacity");
        await release();
        await store.query("DELETE FROM lux_project_limits WHERE owner=$1", [
          store.owner,
        ]);
        await enqueueScheduled(store, b);
        assert.equal((await store.active())[0]?.scheduled, true);
        await startQueuedRun(store, b);
        const agent = await store.get("agent", b);
        assert.equal(agent.queuedStart, undefined);
        assert.match(agent.queuedStartError!, /already has an unfinished run/);
        await release();
        await startQueuedRun(store, b);
        assert.equal((await store.list("run")).length, 2);
      },
    );
    for (const delay of [10000, 2 * 60 * 60000]) {
      await t.test(
        `editing a waiting schedule to start ${delay / 1000} seconds from now gives it a fresh wait`,
        async (t) => {
          const { user, store, create, start, release } = await workspace();
          t.after(release);
          assert.equal((await start(await create("main"))).status, 201);
          const id = await create("main");
          const original = Date.now() - 2 * 60 * 60000;
          await store.update("agent", id, {
            intervalMinutes: 1440,
            nextRunAt: original,
          });
          await enqueueScheduled(store, id);
          const waiting = await store.get("agent", id);
          assert.equal(waiting.scheduleWaitingSince, original);
          const due = Date.now() + delay;
          assert.equal(due < waiting.nextRunAt!, delay === 10000);
          const edit = await f.call(user, "/agents/" + id, "PUT", {
            ...waiting,
            intervalMinutes: 60,
            scheduleStartAt: new Date(due).toISOString(),
          });
          assert.equal(edit.status, 200, JSON.stringify(edit.data));
          assert.equal(edit.data.nextRunAt, due);
          t.mock.method(Date, "now", () => due);
          await enqueueScheduled(store, id);
          const saved = await store.get("agent", id);
          assert.equal(saved.skippedScheduledRuns, undefined);
          assert.equal(saved.scheduleWaitingSince, due);
          assert.equal(edit.data.scheduleWaitingSince, undefined);
          assert.equal((await store.list("run")).length, 1);
        },
      );
    }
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
        const original = due - 2 * 60 * 60000;
        await store.update("agent", b, {
          scheduleWaitingSince: original,
          nextRunAt: Date.now() - 1,
        });
        await enqueueScheduled(store, b);
        assert.equal(
          (await store.get("agent", b)).scheduleWaitingSince,
          original,
        );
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
    await t.test(
      "a branch wait cannot revive a missed cron or outlive its deadline",
      async (t) => {
        const { store, create, start, release } = await workspace();
        t.after(release);
        const minute = 60000;
        const due = Math.floor(Date.now() / minute) * minute;
        const time = new Date(due);
        const daily = `${time.getUTCMinutes()} ${time.getUTCHours()} * *`;
        let now = due;
        t.mock.method(Date, "now", () => now);
        const schedule = async (day = "*") => {
          const id = await create("main");
          await store.update("agent", id, {
            cronExpression: daily + " " + day,
            nextRunAt: due,
          });
          return id;
        };
        const late = await schedule();
        const alreadyLate = await schedule();
        const deferred = await schedule();
        await enqueueScheduled(store, deferred, true);
        const tomorrow = await schedule();
        const weekly = await schedule(String(time.getUTCDay()));
        assert.equal((await start(await create("main"))).status, 201);
        for (const id of [tomorrow, weekly]) await enqueueScheduled(store, id);
        now += 3 * minute;
        await enqueueScheduled(store, alreadyLate);
        assert.equal(
          (await store.get("agent", alreadyLate)).lastScheduleSkipReason,
          "The scheduled time was missed.",
        );
        await release();
        const missed = async (id: string) => {
          await enqueueScheduled(store, id);
          const saved = await store.get("agent", id);
          assert.equal(saved.skippedScheduledRuns, 1);
          assert.equal(
            saved.lastScheduleSkipReason,
            "The scheduled time was missed.",
          );
          assert.equal(saved.scheduleWaitingSince, undefined);
          assert.equal((await store.active()).length, 0);
        };
        await missed(late);
        await missed(deferred);
        now = due + 24 * 60 * minute;
        await missed(tomorrow);
        now += 60 * minute;
        await missed(weekly);
      },
    );
    await t.test(
      "45 daily cron times survive gaps between branch checks",
      async (t) => {
        const { store, create, start, release } = await workspace();
        t.after(release);
        const minute = 60000;
        // Keep the simulated retries in PostgreSQL's past, with the next daily
        // occurrence still in its future. Three ticks can pass between visits.
        const due = Math.floor(Date.now() / minute) * minute - 180 * minute;
        let now = due;
        t.mock.method(Date, "now", () => now);
        const time = new Date(due);
        const cronExpression = `${time.getUTCMinutes()} ${time.getUTCHours()} * * *`;
        assert.equal((await start(await create("main"))).status, 201);
        const ids = [];
        for (let i = 0; i < 45; i++) {
          const id = await create("main");
          ids.push(id);
          await store.update("agent", id, { cronExpression, nextRunAt: due });
          await enqueueScheduled(store, id);
          assert.equal(
            (await store.get("agent", id)).scheduleWaitingSince,
            due,
          );
        }
        await release();
        for (const [tick, id] of ids.entries()) {
          now += 3 * minute;
          const rows = await dueSchedules(tick);
          assert.equal(rows.length, Math.min(20, ids.length - tick));
          await withAutomationDispatch(() =>
            runScheduleBatch(rows, now + 9000, (row) =>
              enqueueScheduled(store, row.id, row.defer),
            ),
          );
          const active = await store.active();
          assert.deepEqual(
            active.map((run) => run.agentId),
            [id],
          );
          await release();
          await settleReservation(
            store,
            active[0]!.id,
            active[0]!.sessionAttempt!,
          );
        }
        for (const id of ids) {
          const saved = await store.get("agent", id);
          assert.equal(saved.scheduledRunsTotal, 1);
          assert.equal(saved.skippedScheduledRuns, undefined);
          assert.equal(saved.nextRunAt, due + 1440 * minute);
        }
      },
    );
    await t.test(
      "more than a batch of branch waits leaves the first free slot for the oldest runnable schedule",
      async (t) => {
        const { store, create, start, release } = await workspace();
        const other = await workspace();
        t.after(release);
        t.after(other.release);
        const blocker = await start(await create("main"));
        assert.equal(blocker.status, 201);
        await store.query(
          "INSERT INTO lux_project_limits(owner,project_id,concurrent_runs) VALUES($1,$2,2)",
          [store.owner, blocker.data.snapshot.agent.projectId],
        );
        const due = Date.now() - 1000;
        const waiting = [];
        for (let i = 0; i < 24; i++) {
          const id = await create(i % 2 ? "main" : undefined);
          waiting.push(id);
          await store.update("agent", id, {
            intervalMinutes: 1440,
            nextRunAt: due - 120000 - i,
          });
          await enqueueScheduled(store, id);
          assert.equal(
            (await store.get("agent", id)).scheduleWaitingSince,
            due - 120000 - i,
          );
          await store.update("agent", id, { nextRunAt: due });
        }
        const later = await create("main", "other");
        const earlier = await create("next");
        const independent = await other.create("main");
        await store.update("agent", later, {
          intervalMinutes: 1440,
          nextRunAt: due - 500,
        });
        await store.update("agent", earlier, {
          intervalMinutes: 1440,
          nextRunAt: due,
          scheduleWaitingSince: due - 60000,
        });
        await other.store.update("agent", independent, {
          intervalMinutes: 1440,
          nextRunAt: due,
        });
        const dispatch = async (tick: number) => {
          const rows = await dueSchedules(tick);
          assert.equal(rows.length, 20);
          await withAutomationDispatch(() =>
            runScheduleBatch(rows, Date.now() + 9000, (row) =>
              enqueueScheduled(new PostgresStore(row.owner), row.id, row.defer),
            ),
          );
        };
        await dispatch(0);
        assert.deepEqual(
          (await other.store.active()).map((r) => r.agentId),
          [independent],
        );
        assert.deepEqual(
          (await store.active()).map((r) => r.agentId),
          [earlier, blocker.data.agentId],
        );
        await store.update("run", blocker.data.id, {
          state: "completed",
          completedAt: new Date().toISOString(),
        });
        await settleReservation(
          store,
          blocker.data.id,
          blocker.data.sessionAttempt,
        );
        await store.query(
          "UPDATE lux_records SET data=data||jsonb_build_object('nextRunAt',$2::bigint) WHERE owner=$1 AND kind='agent' AND data ? 'scheduleWaitingSince'",
          [store.owner, due],
        );
        await dispatch(1);
        assert.deepEqual(
          (await store.active()).map((r) => r.agentId),
          [waiting.at(-1), earlier],
        );
        assert.equal(
          (await store.get("agent", later)).scheduledRunsTotal,
          undefined,
        );
      },
    );
  },
);
