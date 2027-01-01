// A timed schedule must not lose its turn to workspaces that cannot start, to
// schedules that joined later or to a wait that has already ended.
// Real PostgreSQL. The clock is simulated and no provider session is created.
import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { randomUUID } from "node:crypto";
import { runScheduleQueue } from "../src/dispatch.ts";
import { agentSchema } from "../src/domain.ts";
import { enqueueScheduled } from "../src/hosted-runs.ts";
import { operationalHealth } from "../src/operation-backlog.ts";
import { PLATFORM_OWNER } from "../src/platform-limits.ts";
import { PostgresStore } from "../src/postgres.ts";
import { captureScheduleWaits } from "../src/schedule-waits.ts";
import { directoryCompany, directoryGrant } from "./directory-company.ts";
import { person } from "./page-fixture.ts";
import {
  clock,
  delegate,
  MINUTE,
  queueFixture,
  tick,
  workspace,
  type Fixture,
} from "./schedule-queue-fixture.ts";

const missed = "The scheduled time was missed.";

test("a timed schedule keeps its turn until its wait ends", async (t) => {
  const f = await queueFixture(t);
  await t.test("an older wait left by an edit", (t) => checkLeftover(t, f));
  await t.test("directories that do not answer", (t) => checkLookups(t, f));
  await t.test("directories take turns", (t) => checkDraw(t, f));
  await t.test("a full platform", (t) => checkFullPlatform(t, f));
  await t.test("the next time of a short schedule", (t) => checkNext(t, f));
  await t.test("another writer holds a record", (t) => checkLocked(t, f));
  await t.test("a schedule that runs every minute", (t) => checkMinute(t, f));
  await t.test("edits during a wait", (t) => checkEdits(t, f));
  await t.test("a wait that its settings end", (t) => checkLost(t, f));
  await t.test("the operator alert", (t) => checkAlert(t, f));
});

// Edits between two releases in December moved nextRunAt and kept the wait.
async function checkLeftover(t: TestContext, f: Fixture) {
  const at = clock(t);
  for (const [age, cronExpression] of [
    [1440, undefined],
    [60, "0 * * * *"],
    [10, "*/10 * * * *"],
  ] as const) {
    const due = Math.floor(at.due / (60 * MINUTE)) * 60 * MINUTE;
    at.now = due + 5000;
    const w = await workspace(f);
    t.after(w.clear);
    const id = await w.agent(at, {
      nextRunAt: due,
      scheduleWaitingSince: due - age * MINUTE,
      ...(cronExpression ? { cronExpression } : {}),
    });
    await tick(f);
    assert.equal(await w.runs(), 1, `${age} minutes`);
    assert.equal((await w.read(id)).skippedScheduledRuns, undefined);
  }
}

// Companies whose directory gives an error for every lookup.
async function brokenCompanies(
  t: TestContext,
  f: Fixture,
  at: ReturnType<typeof clock>,
  from: number,
  to: number,
  changes: object = {},
) {
  const transport = globalThis.fetch;
  t.mock.method(globalThis, "fetch", (...args: Parameters<typeof fetch>) => {
    const url = new URL(new Request(...args).url);
    if (url.hostname === "api.clerk.com")
      return Promise.resolve(Response.json({ errors: [] }, { status: 400 }));
    return transport(...args);
  });
  const boss = person();
  const owners = [];
  for (let i = from; i < to; i++) {
    const owner = `workspace:${randomUUID()}`;
    const store = new PostgresStore(owner, f.pool);
    const account = await directoryCompany(store, boss, i);
    const w = await workspace(f, owner);
    t.after(w.clear);
    await directoryGrant(store, boss, await w.agent(at, changes), account);
    owners.push(owner);
  }
  return owners;
}

// Three failures end the lookups of a minute. Each company gets to be among
// the first three, or one with a working directory could wait for an hour.
async function checkDraw(t: TestContext, f: Fixture) {
  const at = clock(t);
  const owners = await brokenCompanies(t, f, at, 25, 37);
  const first = new Set<string>();
  for (let i = 0; i < 50; i++) {
    const rows = await tick(f);
    assert.equal(rows.length, 12);
    for (const { owner } of rows.slice(0, 3)) first.add(owner);
    at.now += MINUTE;
  }
  assert.deepEqual(first, new Set(owners));

  // Twenty of them could fill every minute. A workspace that works still
  // starts one each time.
  const joined = { ...at, due: at.now - 5000 };
  await brokenCompanies(t, f, joined, 37, 45);
  const w = await workspace(f);
  t.after(w.clear);
  for (let i = 0; i < 4; i++) await w.agent(joined);
  // The newcomers draw for what is left of the first minute's 20 turns, and one
  // of the 21 gets none. Whoever that is goes first in the next minute.
  const rows = await tick(f);
  assert.equal(rows.length, 20);
  const early = rows.some(({ owner }) => owner === w.owner) ? 1 : 0;
  for (let i = 0; i < 4; i++) {
    assert.equal(await w.runs(), early + i, `minute ${i}`);
    await w.finish();
    at.now += MINUTE;
    await tick(f);
  }
  assert.equal(await w.runs(), 4);
}

async function checkLookups(t: TestContext, f: Fixture) {
  const at = clock(t);
  await brokenCompanies(t, f, at, 0, 25);
  // The same branch twice. Whichever starts, the other needs one check to
  // become a branch wait.
  const shop = await workspace(f);
  t.after(shop.clear);
  const origin = "https://github.com/acme/shop";
  const ids = [
    await shop.agent(at, { branch: "main" }, origin),
    await shop.agent(at, { branch: "main" }, origin),
  ];
  for (let i = 0; i < 6; i++) {
    await tick(f);
    at.now += MINUTE;
  }
  const [run, ...more] = await shop.store.active();
  assert.deepEqual(more, []);
  const other = ids.find((id) => id !== run!.agentId)!;
  assert.equal((await shop.read(other)).scheduleWaitingSince, at.due);
}

// Two places open each minute and two more schedules join. Each one starts in
// the order it came, and one that needs no place does not wait for them.
async function checkFullPlatform(t: TestContext, f: Fixture) {
  const at = clock(t);
  await f.pool.query(
    "INSERT INTO lux_platform_limits(owner,concurrent_runs) VALUES($1,2) ON CONFLICT(owner) DO UPDATE SET concurrent_runs=2",
    [PLATFORM_OWNER],
  );
  const all: Awaited<ReturnType<typeof workspace>>[] = [];
  const join = async (count: number) => {
    await Promise.all(
      Array.from({ length: count }, async () => {
        const w = await workspace(f);
        t.after(w.clear);
        await w.agent(at, { execution: "openai_hosted", nextRunAt: at.now });
        all.push(w);
      }),
    );
  };
  await join(80);
  const local = await workspace(f);
  t.after(local.clear);
  await local.agent(at, { nextRunAt: at.now + 1000 });
  for (let i = 0; i < 80; i++) {
    if (i === 2) assert.equal(await local.runs(), 1, "the local one");
    await tick(f);
    const { rows } = await f.pool.query(
      "UPDATE lux_records SET data=data||'{\"state\":\"completed\"}' WHERE kind='run' AND data->>'execution'='openai_hosted' AND data->>'state'<>'completed' RETURNING id",
    );
    assert.equal(rows.length, 2, `minute ${i}`);
    // The first 80 came together, so any of them can be next.
    if (i >= 40)
      for (const w of all.slice(2 * i, 2 * i + 2))
        assert.equal(await w.runs(), 1, `in order at minute ${i}`);
    at.now += MINUTE;
    await join(2);
  }
  const { rows } = await f.pool.query(
    "SELECT count(*)::int AS n FROM lux_records WHERE kind='agent' AND data ? 'lastScheduleSkipReason' AND data->>'execution'='openai_hosted'",
  );
  assert.equal(rows[0].n, 0, "nobody was skipped");
  for (const [i, w] of all.entries())
    assert.equal(await w.runs(), i < 160 ? 1 : 0, `schedule ${i}`);
}

async function checkNext(t: TestContext, f: Fixture) {
  const at = clock(t);
  const due = Math.floor(at.due / (10 * MINUTE)) * 10 * MINUTE;
  at.now = due + 5000;
  const w = await workspace(f);
  t.after(w.clear);
  // Its only slot stays taken for 24 minutes.
  const first = await w.agent(at, { nextRunAt: due });
  await tick(f);
  const id = await w.agent(at, {
    cronExpression: "*/10 * * * *",
    nextRunAt: due,
  });
  for (let i = 0; i < 24; i++) {
    at.now += MINUTE;
    await tick(f);
  }
  const waiting = await w.read(id);
  assert.equal(waiting.skippedScheduledRuns, 2);
  await w.finish();
  at.now += MINUTE;
  await tick(f);
  assert.equal(await w.runs(), 2, `${first} and then ${id}`);
}

async function checkLocked(t: TestContext, f: Fixture) {
  const at = clock(t);
  const w = await workspace(f);
  const other = await workspace(f);
  t.after(w.clear);
  t.after(other.clear);
  const id = await w.agent(at);
  await other.agent(at, { nextRunAt: at.now + 30000 });
  await captureScheduleWaits(f.pool, at.now);
  await w.store.update("agent", id, { nextRunAt: at.due });
  const holder = await f.pool.connect();
  try {
    await holder.query("BEGIN");
    await holder.query(
      "SELECT FROM lux_schedule_waits WHERE owner=$1 FOR UPDATE",
      [w.owner],
    );
    at.now += MINUTE;
    await tick(f);
    assert.equal(await other.runs(), 1);
  } finally {
    await holder.query("ROLLBACK");
    holder.release();
  }
  at.now += MINUTE;
  await tick(f);
  assert.equal(await w.runs(), 1);
}

async function checkMinute(t: TestContext, f: Fixture) {
  const at = clock(t);
  const w = await workspace(f);
  t.after(w.clear);
  const id = await w.agent(at, { cronExpression: "* * * * *" });
  await captureScheduleWaits(f.pool, at.now);
  at.now = at.due + 90000;
  await tick(f);
  assert.equal(await w.runs(), 1);
  assert.notEqual((await w.read(id)).lastScheduleSkipReason, missed);
}

// An edit keeps the waiting time and its place unless it changes the time. The
// start uses the edited settings.
async function checkEdits(t: TestContext, f: Fixture) {
  const edits: [string, string, object, boolean][] = [
    ["the task", "", { task: "Check the cart" }, true],
    ["the model", "", { model: "gpt-6-luna" }, true],
    ["the run limit", "", { maxScheduledRuns: 9 }, true],
    ["the check limit", "/verification-defaults", { maxMinutes: 9 }, true],
    ["the time", "", { cronExpression: "1 1 1 1 *" }, false],
    ["the time zone", "", { scheduleTimeZone: "Asia/Tokyo" }, false],
  ];
  for (const company of [false, true])
    for (const waiting of [false, true])
      for (const [name, path, change, kept] of edits) {
        const at = clock(t);
        const label = `${name}, company ${company}, checked ${waiting}`;
        const owner = company ? f.workspace : undefined;
        const w = await workspace(f, owner);
        const id = await w.agent(
          at,
          waiting
            ? { nextRunAt: at.due + 30000, scheduleWaitingSince: at.due }
            : {},
        );
        if (company) await delegate(w, id, f.boss);
        await captureScheduleWaits(f.pool, at.now);
        for (let i = 0; i < 20; i++) {
          at.now += MINUTE;
          await captureScheduleWaits(f.pool, at.now);
        }
        const before = await w.read(id);
        const settings = { ...agentSchema.parse(before), ...change };
        const response = await f.open(`/agents/${id}${path}`, {
          ...(company ? {} : { actor: w.owner, owner: w.owner }),
          method: "PUT",
          body: path ? change : settings,
        });
        assert.equal(response.status, 200, `${label} ${await response.text()}`);
        const after = await w.read(id);
        assert.equal(after.nextRunAt === before.nextRunAt, kept, label);
        assert.equal(
          after.scheduleWaitingSince,
          kept ? before.scheduleWaitingSince : undefined,
          label,
        );
        at.now += MINUTE;
        await tick(f);
        const runs = await w.store.active();
        assert.equal(runs.length, kept ? 1 : 0, label);
        if (kept && !path)
          assert.partialDeepStrictEqual(
            runs[0]!.snapshot.agent,
            name === "the run limit" ? {} : change,
            label,
          );
        await w.finish();
        await w.clear();
      }
}

// The time was on record, then its own settings ended the wait.
async function checkLost(t: TestContext, f: Fixture) {
  const time = (at: number) => new Date(at).toISOString();
  const cases: [string, (due: number) => object][] = [
    ["end date", (due) => ({ scheduleEndAt: time(due + 5 * MINUTE) })],
    [
      "allowed hours",
      (due) => ({
        cronExpression: undefined,
        intervalMinutes: 1440,
        scheduleWindow: agentSchema.shape.scheduleWindow.parse({
          start: time(due - MINUTE).slice(11, 16),
          end: time(due + 5 * MINUTE).slice(11, 16),
        }),
      }),
    ],
  ];
  for (const [name, settings] of cases) {
    const at = clock(t);
    const w = await workspace(f);
    t.after(w.clear);
    // Another agent holds the only slot throughout.
    await w.agent(at);
    await tick(f);
    const id = await w.agent(at, settings(at.due));
    for (let i = 0; i < 6; i++) {
      assert.equal((await w.read(id)).skippedScheduledRuns, undefined, name);
      await tick(f);
      at.now += MINUTE;
    }
    assert.equal(await w.runs(), 1, name);
    assert.equal((await w.read(id)).skippedScheduledRuns, 1, name);
    assert.equal((await w.read(id)).lastScheduleSkipReason, missed, name);
  }

  // The month can only run out through an edit while a time waits.
  const at = clock(t);
  const w = await workspace(f);
  t.after(w.clear);
  await w.agent(at);
  await tick(f);
  const id = await w.agent(at, {
    scheduledMonth: time(at.now).slice(0, 7),
    scheduledRuns: 2,
  });
  await tick(f);
  await w.store.update("agent", id, {
    scheduleWindow: agentSchema.shape.scheduleWindow.parse({
      maxRunsPerMonth: 2,
    }),
  });
  at.now += MINUTE;
  await tick(f);
  assert.equal((await w.read(id)).skippedScheduledRuns, 1);
  // A month that was used up before the time came is not a lost wait.
  await w.store.update("agent", id, { nextRunAt: at.now });
  at.now += MINUTE;
  await tick(f);
  assert.equal((await w.read(id)).skippedScheduledRuns, 1);
}

// Operators hear of a queue that stands still and of times that Lux let pass,
// not of a long queue or a workspace that uses all of its own slots.
async function checkAlert(t: TestContext, f: Fixture) {
  const overdue = async () =>
    (
      await operationalHealth(new PostgresStore("__operations__", f.pool))
    ).backlogs.find((item) => item.stage === "schedule")!.overdue;
  const at = clock(t);
  // The health query reads PostgreSQL's own clock.
  const real = Math.floor(performance.timeOrigin + performance.now());
  at.due = Math.floor(real / MINUTE) * MINUTE - 40 * MINUTE;
  const time = new Date(at.due);
  at.cronExpression = `${time.getUTCMinutes()} ${time.getUTCHours()} * * *`;
  await f.pool.query("DELETE FROM lux_schedule_waits");
  const w = await workspace(f);
  t.after(w.clear);
  const id = await w.agent(at);
  for (at.now = at.due + 5000; at.now < real; at.now += MINUTE)
    await captureScheduleWaits(f.pool, at.now);
  assert.equal(await overdue(), 0, "40 minutes in the queue");
  await f.pool.query(
    "UPDATE lux_schedule_waits SET observed_since=observed_since-900000,checked_at=checked_at-900000",
  );
  assert.equal(await overdue(), 1, "nobody looked for 15 minutes");

  // First its own limit holds the time up, then Lux never gives it a turn.
  const first = await w.agent(at, { nextRunAt: at.now });
  await captureScheduleWaits(f.pool, at.now);
  await enqueueScheduled(w.store, first, at.now);
  assert.equal(await w.runs(), 1);
  for (const full of [true, false]) {
    await w.store.update("agent", id, { nextRunAt: at.due - 30 * MINUTE });
    if (!full) await w.finish();
    await captureScheduleWaits(f.pool, at.now);
    await runScheduleQueue(at.now);
    assert.equal(
      (await w.read(id)).skippedScheduledRuns,
      full ? 1 : 2,
      `full: ${full}`,
    );
    assert.equal(await overdue(), full ? 0 : 1, `full: ${full}`);
  }
  await f.pool.query(
    "UPDATE lux_schedule_waits SET missed_at=missed_at-3700000",
  );
  assert.equal(await overdue(), 0, "an hour later");

  // A plain interval has no end to its wait. Its starts can fail for ever.
  at.now = real;
  const every = { cronExpression: undefined, intervalMinutes: 1440 };
  const long = { ...every, nextRunAt: real - 70 * MINUTE };
  const queued = await workspace(f);
  t.after(queued.clear);
  await queued.agent(at, long);
  await captureScheduleWaits(f.pool, at.now);
  assert.equal(await overdue(), 0, "70 minutes in the queue");
  await queued.clear();
  await brokenCompanies(t, f, at, 45, 46, {
    ...every,
    nextRunAt: real - 50 * MINUTE,
  });
  await tick(f);
  assert.equal(await overdue(), 0, "failures for 50 minutes");
  await brokenCompanies(t, f, at, 46, 47, long);
  await tick(f);
  assert.equal(await overdue(), 1, "a directory that fails for 70 minutes");

  const slow = await workspace(f);
  t.after(slow.clear);
  await slow.agent(at, long);
  await f.pool
    .query(`CREATE FUNCTION slow_run() RETURNS trigger LANGUAGE plpgsql AS
    $$ BEGIN RAISE EXCEPTION 'canceling statement due to statement timeout' USING ERRCODE='57014'; END $$;
    CREATE TRIGGER slow_run BEFORE INSERT ON lux_records FOR EACH ROW WHEN (NEW.kind='run') EXECUTE FUNCTION slow_run()`);
  await tick(f);
  await f.pool.query("DROP FUNCTION slow_run CASCADE");
  assert.equal(await slow.runs(), 0);
  assert.equal(await overdue(), 2, "a database that times out");
}
