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
import { scheduleDue } from "../src/schedule.ts";
import { Store } from "./sqlite-store.ts";
import { Runner } from "../src/runner.ts";

const input = agentSchema.parse({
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
      lastRunAt: Date.parse("2026-09-14T08:01:00Z"),
    }),
    false,
  );
  assert.equal(
    due("2026-09-14T09:00:00Z", {
      lastRunAt: Date.parse("2026-09-14T08:00:00Z"),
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
    store.update("agent", agent.id, { lastRunAt: 1 });
    await assert.rejects(restarted.startRun(agent.id, true), /schedule/);
    assert.equal(store.list("run").length, 1);
    const manual = await restarted.startRun(agent.id);
    assert.equal(store.get("agent", agent.id).scheduledRuns, 1);
    store.update("run", manual.id, { state: "stopped" });
    store.update("agent", agent.id, {
      scheduledMonth: "2000-01",
      lastRunAt: 1,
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
    });
    await runner.tick();
    assert.equal(store.list("run").length, 1);
    assert.equal(store.get("agent", agent.id).scheduledRuns, 1);
    store.update("run", store.list("run")[0]!.id, { state: "stopped" });
    store.update("agent", agent.id, { lastRunAt: 1, nextRunAt: 1 });
    await runner.tick();
    assert.equal(store.list("run").length, 1);
  } finally {
    store.close();
    await rm(directory, { recursive: true, force: true });
  }
});
