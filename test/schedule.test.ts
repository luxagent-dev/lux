import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  agentSchema,
  projectSchema,
  scheduleWindowSchema,
} from "../src/domain.ts";
import {
  initialScheduleTime,
  nextEligibleScheduleTime,
  previewSchedule,
  scheduleDue,
  scheduleStopReason,
  validateSchedule,
} from "../src/schedule.ts";
import { Store } from "./sqlite-store.ts";
import { Runner } from "../src/runner.ts";

const input = agentSchema.parse({
  mode: "first",
  projectId: "project",
  name: "Scheduled agent",
  task: "Check login",
  rules: [{ methods: ["GET"], path: "/login", purpose: "test" }],
  intervalMinutes: 60,
  scheduleWindow: {
    days: [1],
    start: "09:00",
    end: "17:00",
    maxRunsPerMonth: 2,
  },
});

test("UTC windows, interval, month boundaries, defaults and validation", () => {
  const agent = {
    ...input,
    id: "agent",
    createdAt: "2026-09-01T00:00:00Z",
    nextRunAt: 1,
  };
  const due = (at: string, changes = {}) =>
    scheduleDue({ ...agent, ...changes }, Date.parse(at));
  assert.equal(due("2026-09-14T08:59:59Z"), false);
  assert.equal(due("2026-09-14T09:00:00Z"), true);
  assert.equal(due("2026-09-14T17:00:00Z"), false);
  assert.equal(due("2026-09-15T09:00:00Z"), false);
  assert.equal(
    due("2026-09-14T09:00:00Z", {
      lastScheduledRunAt: Date.parse("2026-09-14T08:01:00Z"),
    }),
    false,
  );
  assert.equal(
    due("2026-09-14T09:00:00Z", {
      lastScheduledRunAt: Date.parse("2026-09-14T08:00:00Z"),
    }),
    true,
  );
  assert.equal(
    due("2026-09-14T09:00:00Z", {
      scheduledMonth: "2026-09",
      scheduledRuns: 2,
    }),
    false,
  );
  assert.equal(
    due("2026-09-14T09:00:00Z", {
      scheduledMonth: "2026-08",
      scheduledRuns: 2,
    }),
    true,
  );
  assert.equal(due("2026-09-14T09:00:00Z", { intervalMinutes: 0 }), false);
  assert.equal(
    due("2026-09-14T09:00:00Z", {
      nextRunAt: Date.parse("2026-09-14T10:00:00Z"),
    }),
    false,
  );
  const overnight = {
    scheduleWindow: {
      ...input.scheduleWindow,
      days: [6],
      start: "22:00",
      end: "02:00",
    },
  };
  assert.equal(due("2026-09-12T22:00:00Z", overnight), true);
  assert.equal(due("2026-09-13T01:59:59Z", overnight), true);
  assert.equal(due("2026-09-13T02:00:00Z", overnight), false);
  assert.equal(due("2026-09-12T01:00:00Z", overnight), false);
  assert.equal(
    due("2026-09-13T23:59:59Z", { scheduleWindow: undefined }),
    true,
  );
  for (const invalid of [
    { days: [] },
    { days: [7] },
    { days: [1, 1] },
    { start: "24:00" },
    { end: "25:00" },
    { start: "12:00", end: "12:00" },
    { maxRunsPerMonth: 0 },
    { maxRunsPerMonth: 1001 },
  ]) {
    assert.equal(scheduleWindowSchema.safeParse(invalid).success, false);
  }
});

test("finite hourly schedules stop after four admitted attempts", async () => {
  const directory = await mkdtemp(join(tmpdir(), "lux-finite-schedule-"));
  const store = new Store(directory);
  try {
    const project = store.insert(
      "project",
      projectSchema.parse({ name: "Test", origin: "https://example.com" }),
    );
    const agent = store.insert("agent", {
      ...input,
      projectId: project.id,
      intervalMinutes: 60,
      maxScheduledRuns: 4,
      scheduleWindow: scheduleWindowSchema.parse({}),
      nextRunAt: 1,
    });
    const runner = new Runner(store);
    for (let index = 0; index < 4; index++) {
      store.update("agent", agent.id, { nextRunAt: 1, lastScheduledRunAt: 1 });
      const run = await runner.startRun(agent.id, true);
      store.update("run", run.id, { state: "failed" });
    }
    const stopped = store.get("agent", agent.id);
    assert.equal(stopped.scheduledRunsTotal, 4);
    assert.equal(stopped.intervalMinutes, 0);
    assert.equal(stopped.nextRunAt, undefined);
    assert.match(stopped.scheduleDisabledReason!, /Total scheduled run limit/);
    await assert.rejects(runner.startRun(agent.id, true), /schedule/);
  } finally {
    store.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("cron run count, time zone, preview and total budgets", () => {
  const cron = agentSchema.parse({
    ...input,
    intervalMinutes: 0,
    cronExpression: "0 9 * * * x4",
    scheduleTimeZone: "America/New_York",
    scheduleWindow: scheduleWindowSchema.parse({}),
    maxCostCents: 100,
    maxScheduledCostCents: 200,
    maxMinutes: 10,
    maxScheduledMinutes: 40,
  });
  validateSchedule(cron);
  const from = Date.parse("2026-03-07T00:00:00Z");
  assert.deepEqual(previewSchedule(cron, from, 2), [
    "2026-03-07T14:00:00.000Z",
    "2026-03-08T13:00:00.000Z",
  ]);
  assert.deepEqual(
    previewSchedule(
      {
        ...cron,
        scheduleWindow: scheduleWindowSchema.parse({ maxRunsPerMonth: 1 }),
      },
      from,
      2,
    ),
    ["2026-03-07T14:00:00.000Z", "2026-04-01T13:00:00.000Z"],
  );
  assert.equal(
    initialScheduleTime(cron, from),
    Date.parse("2026-03-07T14:00:00Z"),
  );
  assert.equal(
    nextEligibleScheduleTime(cron, Date.parse("2026-03-07T14:00:00Z")),
    Date.parse("2026-03-08T13:00:00Z"),
  );
  assert.equal(
    agentSchema.safeParse({
      ...cron,
      cronExpression: "* * * * * x4",
      maxScheduledRuns: 3,
    }).success,
    false,
  );
  assert.equal(
    agentSchema.safeParse({ ...cron, cronExpression: "* * * * * *" }).success,
    false,
  );
  const edited = {
    ...cron,
    id: "agent",
    createdAt: "2026-03-01T00:00:00Z",
    cronExpression: undefined,
    intervalMinutes: 60,
    scheduledRunsTotal: 1,
    scheduledReservedMinutes: 20,
    scheduledCostCapacityCents: 100,
    maxMinutes: 1,
    maxCostCents: 1,
    maxScheduledMinutes: 30,
    maxScheduledCostCents: 100,
  };
  assert.equal(scheduleStopReason(edited), "Schedule time budget reached.");
  assert.equal(
    scheduleStopReason({ ...edited, maxScheduledMinutes: 100 }),
    "Schedule cost budget reached.",
  );
});

test("a missed final time disables a finite schedule without a catch-up run", async () => {
  const directory = await mkdtemp(join(tmpdir(), "lux-missed-schedule-"));
  const store = new Store(directory);
  class IdleRunner extends Runner {
    override async step(_runId: string) {}
  }
  try {
    const project = store.insert(
      "project",
      projectSchema.parse({ name: "Test", origin: "https://example.com" }),
    );
    const agent = store.insert("agent", {
      ...input,
      projectId: project.id,
      intervalMinutes: 1,
      maxScheduledRuns: 4,
      scheduleWindow: scheduleWindowSchema.parse({}),
      scheduleEndAt: new Date(Date.now() + 10000).toISOString(),
      nextRunAt: Date.now() - 300000,
    });
    await new IdleRunner(store).tick();
    const stopped = store.get("agent", agent.id);
    assert.equal(stopped.intervalMinutes, 0);
    assert.equal(stopped.nextRunAt, undefined);
    assert.equal(stopped.skippedScheduledRuns, 1);
    assert.match(stopped.scheduleDisabledReason!, /end/);
    assert.equal(store.list("run").length, 0);
  } finally {
    store.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("scheduled admission is atomic and retains counts through edits and restarts", async () => {
  const directory = await mkdtemp(join(tmpdir(), "lux-schedule-"));
  let store = new Store(directory);
  try {
    const project = store.insert(
      "project",
      projectSchema.parse({ name: "Test", origin: "https://example.com" }),
    );
    const agent = store.insert("agent", {
      ...input,
      projectId: project.id,
      scheduleWindow: scheduleWindowSchema.parse({ maxRunsPerMonth: 1 }),
      nextRunAt: 1,
    });
    const runner = new Runner(store);
    const attempts = await Promise.allSettled([
      runner.startRun(agent.id, true),
      runner.startRun(agent.id, true),
    ]);
    assert.equal(attempts.filter((r) => r.status === "fulfilled").length, 1);
    const run = store.list("run")[0]!;
    store.update("run", run.id, { state: "failed" });
    assert.equal(store.get("agent", agent.id).scheduledRuns, 1);
    // Editing or disabling a schedule cannot reset the count or last start.
    store.update("agent", agent.id, {
      ...input,
      projectId: project.id,
      scheduleWindow: agent.scheduleWindow,
      nextRunAt: 1,
    });
    store.close();
    store = new Store(directory);
    const restarted = new Runner(store);
    await assert.rejects(restarted.startRun(agent.id, true), /schedule/);
    // The monthly limit must still block after the interval has passed.
    store.update("agent", agent.id, { lastScheduledRunAt: 1 });
    await assert.rejects(restarted.startRun(agent.id, true), /schedule/);
    assert.equal(store.list("run").length, 1);
    const manual = await restarted.startRun(agent.id);
    assert.equal(store.get("agent", agent.id).scheduledRuns, 1);
    store.update("run", manual.id, { state: "stopped" });
    store.update("agent", agent.id, {
      scheduledMonth: "2000-01",
      lastScheduledRunAt: 1,
      nextRunAt: 1,
    });
    await restarted.startRun(agent.id, true);
    assert.equal(store.get("agent", agent.id).scheduledRuns, 1);
  } finally {
    store.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("local scheduler checks windows and charges only scheduled runs", async () => {
  const directory = await mkdtemp(join(tmpdir(), "lux-schedule-tick-"));
  const store = new Store(directory);
  class IdleRunner extends Runner {
    override async step(_runId: string) {}
  }
  try {
    const project = store.insert(
      "project",
      projectSchema.parse({ name: "Test", origin: "https://example.com" }),
    );
    const today = new Date().getUTCDay();
    const agent = store.insert("agent", {
      ...input,
      projectId: project.id,
      scheduleWindow: scheduleWindowSchema.parse({
        days: [(today + 1) % 7],
        maxRunsPerMonth: 1,
      }),
      nextRunAt: 1,
    });
    const runner = new IdleRunner(store);
    await runner.tick();
    assert.equal(store.list("run").length, 0);
    store.update("agent", agent.id, {
      scheduleWindow: scheduleWindowSchema.parse({ maxRunsPerMonth: 1 }),
      nextRunAt: 1,
    });
    await runner.tick();
    assert.equal(store.list("run").length, 1);
    assert.equal(store.get("agent", agent.id).scheduledRuns, 1);
    store.update("run", store.list("run")[0]!.id, { state: "stopped" });
    store.update("agent", agent.id, { lastScheduledRunAt: 1, nextRunAt: 1 });
    await runner.tick();
    assert.equal(store.list("run").length, 1);
  } finally {
    store.close();
    await rm(directory, { recursive: true, force: true });
  }
});

// A schedule set for a fixed daily time must keep that time. Starting the
// agent by hand must not move the next scheduled run or block it.
test("manual runs keep an interval schedule on its saved time", async () => {
  const directory = await mkdtemp(join(tmpdir(), "lux-schedule-manual-"));
  const store = new Store(directory);
  class IdleRunner extends Runner {
    override async step(_runId: string) {}
  }
  try {
    const project = store.insert(
      "project",
      projectSchema.parse({ name: "Test", origin: "https://example.com" }),
    );
    const nightly = Date.now() + 60 * 60000;
    const agent = store.insert("agent", {
      ...input,
      projectId: project.id,
      intervalMinutes: 1440,
      scheduleWindow: scheduleWindowSchema.parse({}),
      nextRunAt: nightly,
    });
    const runner = new IdleRunner(store);
    const manual = await runner.startRun(agent.id);
    assert.equal(store.get("agent", agent.id).nextRunAt, nightly);
    store.update("run", manual.id, { state: "stopped" });
    // The saved time arrives less than a day after the manual run.
    store.update("agent", agent.id, { nextRunAt: Date.now() - 1000 });
    await runner.tick();
    const runs = store.list("run");
    assert.equal(runs.length, 2);
    assert.equal(runs.filter((run) => run.scheduled).length, 1);
    assert.equal(store.get("agent", agent.id).scheduledRuns, 1);
  } finally {
    store.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("editing an archived scheduled agent never writes nextRunAt and enqueueScheduled clears stale nextRunAt", async () => {
  const { randomBytes, randomUUID } = await import("node:crypto");
  const { performanceDatabase } = await import("./performance-database.ts");
  const { PostgresStore } = await import("../src/postgres.ts");
  const { hostedAPI, csrf } = await import("../src/hosted-api.ts");
  const { enqueueScheduled } = await import("../src/hosted-runs.ts");
  const { operationalHealth } = await import("../src/operation-backlog.ts");
  const previousDb = process.env.DATABASE_URL;
  const previousCsrf = process.env.LUX_CSRF_SECRET;
  const previousOrigin = process.env.APP_ORIGIN;
  const db = await performanceDatabase();
  try {
    process.env.DATABASE_URL = db.url;
    process.env.LUX_CSRF_SECRET = randomBytes(32).toString("hex");
    process.env.APP_ORIGIN = "https://lux.example.test";
    const owner = `clerk:user_${randomUUID()}`;
    const store = new PostgresStore(owner, db.pool);
    const token = csrf(owner);
    const send = (path: string, method: string, body?: unknown) =>
      hostedAPI(
        new Request(`https://lux.example.test${path}`, {
          method,
          headers: {
            origin: "https://lux.example.test",
            "x-lux-csrf": token,
            ...(body !== undefined
              ? { "content-type": "application/json" }
              : {}),
          },
          body: body !== undefined ? JSON.stringify(body) : undefined,
        }),
        owner,
        undefined,
        store,
      );

    const project = (await (
      await send("/api/projects", "POST", {
        name: "Archive Schedule",
        origin: "https://archive-schedule.example.test",
      })
    ).json()) as { id: string };
    const created = (await (
      await send("/api/agents", "POST", {
        projectId: project.id,
        name: "Scheduled",
        intervalMinutes: 1,
      })
    ).json()) as { id: string; nextRunAt?: number };
    assert(typeof created.nextRunAt === "number");

    const archivedRes = await send(
      `/api/agents/${created.id}/organization`,
      "POST",
      { action: "archive" },
    );
    assert.equal(archivedRes.status, 200);

    // Editing as a write-only API token must succeed and keep nextRunAt unset.
    const writeOnlyRes = await hostedAPI(
      new Request(`https://lux.example.test/api/agents/${created.id}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name: "Renamed archived" }),
      }),
      owner,
      { id: randomUUID(), owner, scopes: ["read", "write"] },
      store,
    );
    assert.equal(writeOnlyRes.status, 200);
    const edited = (await writeOnlyRes.json()) as {
      name: string;
      archivedAt?: string;
      nextRunAt?: number;
    };
    assert.equal(edited.name, "Renamed archived");
    assert(edited.archivedAt);
    assert.equal(edited.nextRunAt, undefined);

    // Even if a legacy archived row has a stale past nextRunAt, backlog ignores it
    // and enqueueScheduled clears it.
    await store.update("agent", created.id, { nextRunAt: Date.now() - 60_000 });
    const health = await operationalHealth(store);
    const scheduleBacklog = health.backlogs.find(
      (item) => item.stage === "schedule",
    );
    assert.equal(scheduleBacklog?.pending, 0);
    await enqueueScheduled(store, created.id);
    assert.equal((await store.get("agent", created.id)).nextRunAt, undefined);
  } finally {
    if (previousDb === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = previousDb;
    if (previousCsrf === undefined) delete process.env.LUX_CSRF_SECRET;
    else process.env.LUX_CSRF_SECRET = previousCsrf;
    if (previousOrigin === undefined) delete process.env.APP_ORIGIN;
    else process.env.APP_ORIGIN = previousOrigin;
    await db.close();
  }
});
