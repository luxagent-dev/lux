// The schedule queue starts work and spends money from a saved record. A crash,
// a stale or missing record, or an outage must never start a time twice, start
// one that was edited or ended, or reserve credits without a run.
// Real PostgreSQL. The clock is simulated and no provider session is created.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test, { type TestContext } from "node:test";
import { requestAccountDeletion } from "../src/account-openai.ts";
import { organizeAgent } from "../src/agent-organization.ts";
import {
  runScheduleBatch,
  withAutomationDispatch,
} from "../src/automation-grants.ts";
import { dispatchTick, queuedSchedules } from "../src/dispatch.ts";
import { agentSchema, projectSchema } from "../src/domain.ts";
import { enqueueScheduled } from "../src/hosted-runs.ts";
import { PostgresStore } from "../src/postgres.ts";
import {
  captureScheduleWaits,
  scheduleRevisionSql,
} from "../src/schedule-waits.ts";
import { seal } from "../src/secrets.ts";
import { noHostedWorkers } from "../src/worker-host.ts";
import { enterpriseStorage } from "./enterprise-storage.ts";
import { pageFixture, person } from "./page-fixture.ts";
import { publicGithub } from "./public-github.ts";

const MINUTE = 60000;
const missed = "The scheduled time was missed.";
type Fixture = Awaited<ReturnType<typeof pageFixture>>;

test("the schedule queue starts each recorded time at most once", async (t) => {
  const f = await pageFixture();
  t.after(() => f.close());
  const storage = await enterpriseStorage();
  t.after(() => storage.close());
  const github = publicGithub({ "acme/shop": ["main", "next"] });
  t.after(() => github.restore());
  const settings = {
    // Agents on local workers need no provider, so more than the hosted limit
    // can start in one test.
    LUX_RUNTIME: "local",
    LUX_LOCAL_INSTANCE: "lux-local-0123456789abcdef",
    LUX_WORKER_IMAGE: "a".repeat(64),
    LUX_WORKER_ORIGIN: "http://host.containers.internal:1",
    LUX_WORKER_SECCOMP: "/offline",
    LUX_HOSTED_ANTHROPIC_API_KEY: "sk-ant-offline-test",
    NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY: "pk_test_offline",
    CLERK_SECRET_KEY: "sk_test_offline",
    CLERK_WEBHOOK_SIGNING_SECRET: "offline",
    CRON_SECRET: "offline",
  };
  const previous = Object.keys(settings).map(
    (key) => [key, process.env[key]] as const,
  );
  t.after(() => {
    for (const [key, value] of previous)
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
  });
  Object.assign(process.env, settings);
  const transport = globalThis.fetch;
  t.mock.method(
    globalThis,
    "fetch",
    async (...args: Parameters<typeof fetch>) => {
      const url = new URL(new Request(...args).url);
      if (url.hostname !== "api.anthropic.com") return transport(...args);
      return Response.json(
        url.pathname.startsWith("/v1/models/")
          ? { id: url.pathname.split("/").at(-1) }
          : { data: [], has_more: false },
      );
    },
  );
  await t.test("off by default", (t) => checkSwitch(t, f));
  await t.test("a crash between any two steps", (t) => checkCrashes(t, f));
  await t.test("reasons that block a start", (t) => checkBlocked(t, f));
  await t.test("late, missing and stale records", (t) => checkRecords(t, f));
  await t.test("a release is not an edit", (t) => checkRelease(t, f));
  await t.test("turns between workspaces", (t) => checkTurns(t, f));
  await t.test("branch waits", (t) => checkBranches(t, f));
});

// Every case gets its own hour, still in PostgreSQL's past.
function clock(t: TestContext) {
  const due = Math.floor(Date.now() / MINUTE) * MINUTE - 180 * MINUTE;
  const time = new Date(due);
  const state = {
    now: due + 5000,
    due,
    cronExpression: `${time.getUTCMinutes()} ${time.getUTCHours()} * * *`,
  };
  t.mock.method(Date, "now", () => state.now);
  return state;
}
type Clock = ReturnType<typeof clock>;
type Workspace = Awaited<ReturnType<typeof workspace>>;

async function workspace(f: Fixture, company = false) {
  const owner = company ? `workspace:${randomUUID()}` : person();
  const store = new PostgresStore(owner, f.pool);
  if (company)
    await f.pool.query(
      "INSERT INTO lux_workspaces(owner,name,owner_actor) VALUES($1,'Acme',$2)",
      [owner, person()],
    );
  await f.pool.query(
    "INSERT INTO lux_openai_keys(owner,value,validated) VALUES($1,$2,true)",
    [owner, seal("offline", `${owner}:openai`)],
  );
  await f.pool.query(
    "INSERT INTO lux_limits(owner,concurrent_runs,monthly_cents) VALUES($1,1,100000)",
    [owner],
  );
  const agent = async (
    at: Clock,
    changes: object = {},
    origin = `https://p${randomUUID()}.example.test`,
  ) => {
    const project = await store.insert(
      "project",
      projectSchema.parse({ origin }),
    );
    const { id } = await store.insert("agent", {
      ...agentSchema.parse({
        projectId: project.id,
        execution: "local_worker",
        maxCostCents: 5,
        schedulePaymentMethod: "customer_key",
        cronExpression: at.cronExpression,
      }),
      nextRunAt: at.due,
      ...changes,
    });
    return id;
  };
  const read = (id: string) => store.get("agent", id);
  const runs = async () => (await store.list("run")).length;
  const reserved = async () =>
    (
      await f.pool.query(
        `SELECT (SELECT count(*) FROM lux_reservations WHERE owner=$1)::int AS keys,
           (SELECT count(*) FROM lux_prepaid_reservations WHERE owner=$1)::int AS credits`,
        [owner],
      )
    ).rows[0] as { keys: number; credits: number };
  const finish = async () => {
    for (const run of await store.active())
      await store.update("run", run.id, { state: "completed" });
    await f.pool.query("DELETE FROM lux_jobs WHERE owner=$1", [owner]);
  };
  const clear = () =>
    f.pool.query("DELETE FROM lux_records WHERE owner=$1 AND kind='agent'", [
      owner,
    ]);
  return { owner, store, agent, read, runs, reserved, finish, clear };
}

// One dispatch of the queue, as the dispatcher runs it.
async function tick(f: Fixture) {
  const captured = Date.now();
  await captureScheduleWaits(f.pool, captured);
  const rows = await queuedSchedules(captured);
  await withAutomationDispatch(() =>
    runScheduleBatch(rows, captured + 9000, (row) =>
      enqueueScheduled(
        new PostgresStore(row.owner, f.pool),
        row.id,
        false,
        undefined,
        captured,
      ),
    ),
  );
  return rows;
}

async function checkSwitch(t: TestContext, f: Fixture) {
  const at = clock(t);
  const w = await workspace(f);
  t.after(w.clear);
  // First seen on time, then left waiting longer than the usual two minutes.
  await w.agent(at);
  await captureScheduleWaits(f.pool, at.now);
  for (let i = 0; i < 4; i++) {
    at.now += MINUTE;
    await captureScheduleWaits(f.pool, at.now);
  }
  const id = (await w.store.list("agent"))[0]!.id;
  const before = process.env.LUX_SCHEDULE_QUEUE;
  t.after(() => {
    if (before === undefined) delete process.env.LUX_SCHEDULE_QUEUE;
    else process.env.LUX_SCHEDULE_QUEUE = before;
  });
  process.env.LUX_SCHEDULE_QUEUE = "on";
  // Nothing may start while the records cannot be written.
  await f.pool.query("ALTER TABLE lux_schedule_waits RENAME TO unavailable");
  await dispatchTick(noHostedWorkers);
  await f.pool.query("ALTER TABLE unavailable RENAME TO lux_schedule_waits");
  assert.equal(await w.runs(), 0);
  assert.equal((await w.read(id)).nextRunAt, at.due);
  assert.equal((await w.read(id)).skippedScheduledRuns, undefined);
  await dispatchTick(noHostedWorkers);
  assert.equal(await w.runs(), 1);
  // Without the switch the same wait is too old to start.
  await w.finish();
  delete process.env.LUX_SCHEDULE_QUEUE;
  const old = await w.agent(at);
  await dispatchTick(noHostedWorkers);
  assert.equal(await w.runs(), 1);
  assert.equal((await w.read(old)).lastScheduleSkipReason, missed);
}

// End the database connection after each write in turn, for a start on the
// person's own key and one on credits. What is left must be the untouched time.
async function checkCrashes(t: TestContext, f: Fixture) {
  const at = clock(t);
  let writes = 0;
  let stopAt = 0;
  const query = PostgresStore.prototype.query;
  t.mock.method(
    PostgresStore.prototype,
    "query",
    async function (this: PostgresStore, sql: string, values?: unknown[]) {
      const result = await query.call(this, sql, values);
      if (
        /^\s*(INSERT|UPDATE|DELETE|RELEASE)/i.test(sql) &&
        ++writes === stopAt
      ) {
        const { rows } = await query.call(this, "SELECT pg_backend_pid() AS n");
        await f.pool.query("SELECT pg_terminate_backend($1)", [rows[0].n]);
      }
      return result;
    },
  );
  for (const credits of [false, true]) {
    const w = await workspace(f);
    t.after(w.clear);
    if (credits)
      await f.pool.query(
        "INSERT INTO lux_prepaid_accounts(owner,stripe_customer_id,metronome_customer_id,metronome_contract_id,available_usd_micros) VALUES($1,$2,$3,$4,5000000)",
        [w.owner, `cus_${randomUUID()}`, randomUUID(), randomUUID()],
      );
    const id = await w.agent(
      at,
      credits
        ? {
            execution: "openai_hosted",
            schedulePaymentMethod: "prepaid",
            model: "claude-sonnet-5-5",
            maxCostCents: 100,
          }
        : {},
    );
    const one = { keys: 1, credits: credits ? 1 : 0 };
    const captured = at.now;
    await captureScheduleWaits(f.pool, captured);
    const admit = () =>
      enqueueScheduled(w.store, id, false, undefined, captured);
    const saved = await w.read(id);
    const balance = async () =>
      (
        await f.pool.query(
          "SELECT available_usd_micros FROM lux_prepaid_accounts WHERE owner=$1",
          [w.owner],
        )
      ).rows[0]?.available_usd_micros;
    const funds = await balance();
    let steps = 0;
    for (stopAt = 1; ; stopAt++) {
      writes = 0;
      const error = await admit().then(
        () => undefined,
        (error: unknown) => error,
      );
      if (writes < stopAt) {
        assert.equal(error, undefined);
        break;
      }
      steps++;
      assert.ok(error, `the crash after write ${stopAt} was noticed`);
      assert.equal(await w.runs(), 0);
      assert.deepEqual(await w.reserved(), { keys: 0, credits: 0 });
      assert.deepEqual(await w.read(id), saved);
      assert.equal(await balance(), funds);
    }
    stopAt = 0;
    assert.ok(steps >= 6, `${steps} writes`);
    assert.equal(await w.runs(), 1);
    assert.deepEqual(await w.reserved(), one);
    assert.equal((await w.read(id)).scheduledRunsTotal, 1);
    if (credits) assert.notEqual(await balance(), funds);
    // The response was lost after the commit. The same turn and later ones
    // find nothing to do, even once the first run has ended.
    await w.finish();
    await admit();
    for (let i = 0; i < 3; i++) {
      at.now += MINUTE;
      await tick(f);
    }
    assert.equal(await w.runs(), 1);
    assert.deepEqual(await w.reserved(), one);
    at.now = captured;
  }

  // A crash after the turn was taken costs a minute, not the start.
  const w = await workspace(f);
  t.after(w.clear);
  await w.agent(at);
  await captureScheduleWaits(f.pool, at.now);
  assert.equal((await queuedSchedules(at.now)).length, 1);
  assert.equal(await w.runs(), 0);
  at.now += MINUTE;
  await tick(f);
  assert.equal(await w.runs(), 1);
}

// Change something after the tick recorded the time and chose who gets a turn.
async function checkBlocked(t: TestContext, f: Fixture) {
  const at = clock(t);
  const cases: [string, (w: Workspace, id: string) => Promise<unknown>][] = [
    // Without a change the same steps start a run.
    ["no change", async () => {}],
    [
      "a new time",
      (w, id) => w.store.update("agent", id, { nextRunAt: at.due + 120000 }),
    ],
    [
      "another payment method at the same time",
      (w, id) =>
        w.store.update("agent", id, { schedulePaymentMethod: "prepaid" }),
    ],
    [
      "another task at the same time",
      (w, id) => w.store.update("agent", id, { task: "Check the cart" }),
    ],
    [
      "disabled",
      (w, id) => w.store.update("agent", id, { cronExpression: undefined }),
    ],
    ["archived", (w, id) => organizeAgent(w.store, id, { action: "archive" })],
    [
      "archived and restored",
      async (w, id) => {
        await organizeAgent(w.store, id, { action: "archive" });
        await organizeAgent(w.store, id, { action: "restore" });
      },
    ],
    [
      "deleted agent",
      (w, id) =>
        f.pool.query("DELETE FROM lux_records WHERE owner=$1 AND id=$2", [
          w.owner,
          id,
        ]),
    ],
    ["deleted account", (w) => requestAccountDeletion(w.store)],
    [
      "deleted wait",
      (w) =>
        f.pool.query("DELETE FROM lux_schedule_waits WHERE owner=$1", [
          w.owner,
        ]),
    ],
  ];
  for (const [name, change] of cases) {
    const w = await workspace(f);
    const id = await w.agent(at);
    const captured = at.now;
    await captureScheduleWaits(f.pool, captured);
    assert.equal((await queuedSchedules(captured))[0]!.id, id, name);
    await change(w, id);
    await enqueueScheduled(w.store, id, false, undefined, captured).catch(
      (error: { status?: number }) => assert.equal(error.status, 404, name),
    );
    const starts = name === "no change" ? 1 : 0;
    assert.equal(await w.runs(), starts, name);
    assert.deepEqual(await w.reserved(), { keys: starts, credits: 0 }, name);
    await w.clear();
  }

  // A company agent starts as its service account, unless the workspace goes.
  for (const deleted of [false, true]) {
    const w = await workspace(f, true);
    const id = await w.agent(at);
    const account = randomUUID();
    const boss = person();
    await f.pool.query(
      "INSERT INTO lux_workspace_members(id,owner,actor,role) VALUES(gen_random_uuid(),$1,$2,'admin')",
      [w.owner, boss],
    );
    await f.pool.query(
      "INSERT INTO lux_workspace_service_accounts(id,owner,name,role,created_by) VALUES($1,$2,'Checks','operator',$3)",
      [account, w.owner, boss],
    );
    await f.pool.query(
      "INSERT INTO lux_automation_grants(owner,agent_id,service_account_id,actor) VALUES($1,$2,$3,$4)",
      [w.owner, id, account, boss],
    );
    await f.pool.query(
      "UPDATE lux_records SET data=data||jsonb_build_object('automationId',$3::text) WHERE owner=$1 AND id=$2",
      [w.owner, id, account],
    );
    await captureScheduleWaits(f.pool, at.now);
    if (deleted)
      await f.pool.query(
        "UPDATE lux_workspaces SET deleted_at=now() WHERE owner=$1",
        [w.owner],
      );
    await enqueueScheduled(w.store, id, false, undefined, at.now);
    assert.equal(await w.runs(), deleted ? 0 : 1, `deleted: ${deleted}`);
    await w.clear();
  }

  // A record from an earlier dispatch says nothing about this one.
  const stale = await workspace(f);
  const unseen = await stale.agent(at);
  await captureScheduleWaits(f.pool, at.now);
  const start = (captured: number) =>
    enqueueScheduled(stale.store, unseen, false, undefined, captured);
  await start(at.now + MINUTE);
  assert.equal(await stale.runs(), 0);
  assert.equal((await stale.read(unseen)).nextRunAt, at.due);
  await start(at.now);
  assert.equal(await stale.runs(), 1);
  await stale.clear();

  // These settings end while the time waits in the queue.
  const month = new Date(at.now).toISOString().slice(0, 7);
  const window = { ...agentSchema.shape.scheduleWindow.parse(undefined) };
  const limits: [string, object][] = [
    ["none", {}],
    [
      "end date",
      { scheduleEndAt: new Date(at.due + 5 * MINUTE).toISOString() },
    ],
    ["total", { maxScheduledRuns: 2, scheduledRunsTotal: 2 }],
    ["minutes", { maxScheduledMinutes: 1 }],
    ["cost", { maxScheduledCostCents: 5, scheduledCostCapacityCents: 5 }],
    [
      "month",
      {
        scheduleWindow: { ...window, maxRunsPerMonth: 2 },
        scheduledMonth: month,
        scheduledRuns: 2,
      },
    ],
  ];
  const ended = [];
  for (const [name, limit] of limits) {
    const w = await workspace(f);
    t.after(w.clear);
    ended.push({ name, w, id: await w.agent(at, limit) });
  }
  // Each time is on record throughout, so only its limit can stop it.
  for (let i = 0; i < 6; i++) {
    await captureScheduleWaits(f.pool, at.now);
    if (i < 5) at.now += MINUTE;
  }
  for (const { name, w, id } of ended) {
    await enqueueScheduled(w.store, id, false, undefined, at.now);
    assert.equal(await w.runs(), name === "none" ? 1 : 0, name);
    assert.notEqual((await w.read(id)).nextRunAt, at.due, name);
  }
}

async function checkRecords(t: TestContext, f: Fixture) {
  const at = clock(t);
  const seen = async (ticks: number) => {
    for (let i = 0; i < ticks; i++) {
      at.now += MINUTE;
      await captureScheduleWaits(f.pool, at.now);
    }
  };
  const skipped = async (w: Workspace, id: string) => {
    const saved = await w.read(id);
    assert.equal(await w.runs(), 0);
    assert.equal(saved.lastScheduleSkipReason, missed);
    assert.equal(saved.skippedScheduledRuns, 1);
    assert.equal(saved.nextRunAt, at.due + 1440 * MINUTE);
  };
  {
    // A turn 50 minutes later still starts a time that was seen at once.
    const w = await workspace(f);
    await w.agent(at);
    await captureScheduleWaits(f.pool, at.now);
    await seen(50);
    await tick(f);
    assert.equal(await w.runs(), 1);
    await w.clear();
  }
  {
    // An hour is the limit, also when no turn came before.
    at.now = at.due + 5000;
    const w = await workspace(f);
    const id = await w.agent(at);
    await captureScheduleWaits(f.pool, at.now);
    await seen(60);
    await tick(f);
    await skipped(w, id);
    await w.clear();
  }
  {
    // So is the next time of a schedule that repeats sooner.
    at.now = at.due + 5000;
    const w = await workspace(f);
    const id = await w.agent(at, { cronExpression: "*/10 * * * *" });
    await w.store.update("agent", id, {
      nextRunAt: Math.floor(at.due / 600000) * 600000,
    });
    at.now = Math.floor(at.due / 600000) * 600000 + 5000;
    await captureScheduleWaits(f.pool, at.now);
    await seen(10);
    await tick(f);
    assert.equal(await w.runs(), 0);
    assert.equal((await w.read(id)).lastScheduleSkipReason, missed);
    await w.clear();
  }
  {
    // One missed dispatch keeps the wait. An outage ends it, and none of the
    // times that passed during the outage start afterwards.
    at.now = at.due + 5000;
    const w = await workspace(f);
    const id = await w.agent(at);
    await captureScheduleWaits(f.pool, at.now);
    at.now += 2 * MINUTE + 20000;
    await captureScheduleWaits(f.pool, at.now);
    at.now += 10 * MINUTE;
    await tick(f);
    await skipped(w, id);
    await tick(f);
    assert.equal(await w.runs(), 0);
    await w.clear();
  }
  {
    // A lock held past the two minutes hides the time from the queue. It is
    // skipped once, other workspaces go on and the next time works.
    at.now = at.due + 5000;
    const w = await workspace(f);
    const other = await workspace(f);
    const id = await w.agent(at);
    await other.agent(at);
    const holder = await f.pool.connect();
    try {
      await holder.query("BEGIN");
      await holder.query(
        "SELECT FROM lux_records WHERE owner=$1 AND id=$2 FOR UPDATE",
        [w.owner, id],
      );
      for (let i = 0; i < 3; i++) {
        const rows = await tick(f);
        assert.ok(!rows.some((row) => row.id === id));
        at.now += MINUTE;
      }
    } finally {
      await holder.query("ROLLBACK");
      holder.release();
    }
    assert.equal(await other.runs(), 1);
    assert.equal((await w.read(id)).nextRunAt, at.due);
    await tick(f);
    await skipped(w, id);
    at.now = at.due + 1440 * MINUTE + 5000;
    await tick(f);
    assert.equal(await w.runs(), 1);
    assert.equal((await w.read(id)).skippedScheduledRuns, 1);
    await w.clear();
    await other.clear();
  }
}

// Two server versions share these rows during a release.
async function checkRelease(t: TestContext, f: Fixture) {
  const at = clock(t);
  const w = await workspace(f);
  t.after(w.clear);
  const id = await w.agent(at);
  await captureScheduleWaits(f.pool, at.now);
  const rewrite = (data: object) =>
    f.pool.query("UPDATE lux_records SET data=$3 WHERE owner=$1 AND id=$2", [
      w.owner,
      id,
      JSON.stringify(data),
    ]);
  const saved = Object.entries(await w.read(id));
  // Another key order, a null for an absent field and the server's own fields.
  await rewrite({
    ...Object.fromEntries(saved.toReversed()),
    branch: null,
    updatedAt: new Date(at.now).toISOString(),
    listOrder: 7,
    lastRunAt: at.now,
  });
  for (let i = 0; i < 5; i++) {
    at.now += MINUTE;
    await captureScheduleWaits(f.pool, at.now);
  }
  await tick(f);
  assert.equal(await w.runs(), 1);

  // A changed expression makes every open wait look edited in that release.
  // Only change this value together with a plan for those waits.
  const { rows } = await f.pool.query(
    `SELECT encode(${scheduleRevisionSql},'hex') AS revision
     FROM (SELECT $1::jsonb AS data) a`,
    [
      {
        name: "Shop",
        cronExpression: "0 9 * * *",
        maxCostCents: 100,
        branch: null,
        scheduleWindow: { days: [1, 2], start: "00:00" },
        nextRunAt: 1,
        updatedAt: "2026-01-01T00:00:00.000Z",
      },
    ],
  );
  assert.equal(
    rows[0].revision,
    "fb481a0106d45089ffc1c89700c15d14a76a8051d884fb00b2c6b7c8521002e2",
  );
}

async function checkTurns(t: TestContext, f: Fixture) {
  const at = clock(t);
  const add = async (count: number, times: number) => {
    const added = [];
    for (let i = 0; i < count; i++) {
      const w = await workspace(f);
      t.after(w.clear);
      for (let n = 0; n < times; n++)
        await w.agent({ ...at, due: at.now - 5000 });
      added.push(w);
    }
    return added;
  };
  const counts = (list: Workspace[]) => Promise.all(list.map((w) => w.runs()));
  const busy = await add(20, 3);
  const single = await add(20, 1);
  const all = [...busy, ...single];
  const next = async () => {
    assert.ok((await tick(f)).length <= 20);
    for (const w of all) await w.finish();
    at.now += MINUTE;
  };
  // Two rounds of 20 give all 40 workspaces exactly one start.
  await next();
  await next();
  assert.deepEqual(await counts(all), Array(40).fill(1));
  // Those already waiting go before workspaces that join now, then after them.
  const late = await add(20, 1);
  all.push(...late);
  await next();
  assert.deepEqual(await counts(busy), Array(20).fill(2));
  assert.deepEqual(await counts(late), Array(20).fill(0));
  await next();
  assert.deepEqual(await counts(late), Array(20).fill(1));
  assert.deepEqual(await counts(busy), Array(20).fill(2));
}

async function checkBranches(t: TestContext, f: Fixture) {
  const at = clock(t);
  const w = await workspace(f);
  t.after(w.clear);
  await f.pool.query("UPDATE lux_limits SET concurrent_runs=2 WHERE owner=$1", [
    w.owner,
  ]);
  const origin = "https://github.com/acme/shop";
  const first = await w.agent(at, { branch: "main" }, origin);
  const second = await w.agent(at, { branch: "main" }, origin);
  await tick(f);
  assert.equal((await w.store.active())[0]!.agentId, first);
  // The other one reads the same branch. It may wait past the hour.
  for (let i = 0; i < 90; i++) {
    at.now += MINUTE;
    if (i % 30 === 0) await tick(f);
    else await captureScheduleWaits(f.pool, at.now);
  }
  let waiting = await w.read(second);
  assert.equal(waiting.scheduleWaitingSince, at.due);
  assert.equal(waiting.skippedScheduledRuns, undefined);
  // The branch is free again but every slot is taken. It now has an hour for
  // a slot, however long ago its branch was last checked.
  await w.finish();
  await f.pool.query("UPDATE lux_limits SET concurrent_runs=1 WHERE owner=$1", [
    w.owner,
  ]);
  await f.pool.query(
    `INSERT INTO lux_jobs(owner,run_id,token_hash,token_box,attempt_id,expires_at)
     VALUES ($1,gen_random_uuid(),'offline','offline',gen_random_uuid(),now()+interval '1 day')`,
    [w.owner],
  );
  at.now += MINUTE;
  await tick(f);
  waiting = await w.read(second);
  assert.equal(waiting.scheduleWaitingSince, at.now);
  for (let i = 0; i < 40; i++) {
    at.now += MINUTE;
    await captureScheduleWaits(f.pool, at.now);
  }
  await f.pool.query("DELETE FROM lux_jobs WHERE owner=$1", [w.owner]);
  at.now += MINUTE;
  await tick(f);
  assert.equal((await w.store.active())[0]!.agentId, second);
  assert.equal(await w.runs(), 2);
}
