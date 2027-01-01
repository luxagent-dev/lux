// 500 timed schedules come due in the same minute, a fifth of them in one
// workspace, while two schedulers run at once. Each must be on record in that
// minute and start once, and every workspace must get its turns.
// Real PostgreSQL and dispatcher. The clock is simulated and no worker starts.
import assert from "node:assert/strict";
import test from "node:test";
import { changeAllowance } from "../src/account-allowances.ts";
import { withAutomationDispatch } from "../src/automation-grants.ts";
import { dispatchTick, runScheduleQueue } from "../src/dispatch.ts";
import { captureScheduleWaits } from "../src/schedule-waits.ts";
import { noHostedWorkers } from "../src/worker-host.ts";
import {
  clock,
  MINUTE,
  queueFixture,
  workspace,
} from "./schedule-queue-fixture.ts";

test("500 schedules due in one minute each start once", async (t) => {
  const f = await queueFixture(t);
  const at = clock(t);
  process.env.LUX_MONTHLY_CENTS = "10000000";
  const busy = await workspace(f);
  await changeAllowance(busy.store, busy.owner, {
    concurrentRuns: 10,
    monthlyCents: 100000,
    applyToUserLimits: true,
    reason: "Run ten schedules at once",
  });
  const others = [];
  for (let i = 0; i < 100; i++) others.push(await workspace(f));
  const left = new Map([busy, ...others].map((w) => [w.owner, 0]));
  const add = async (w: typeof busy, count: number) => {
    for (let i = 0; i < count; i++) await w.agent(at);
    left.set(w.owner, count);
  };
  // The busy workspace is first in every other order than the fair one.
  await add(busy, 100);
  await Promise.all(others.map((w) => add(w, 4)));

  const seen = new Set<string>();
  const turns = new Map([...left.keys()].map((owner) => [owner, 0]));
  let minutes = 0;
  for (; seen.size < 500 && minutes < 60; minutes++) {
    // Two servers run the dispatcher. Every third minute both get past its
    // lock, with records of the same minute.
    if (minutes % 3 < 2)
      await Promise.all([
        dispatchTick(noHostedWorkers),
        dispatchTick(noHostedWorkers),
      ]);
    else {
      await captureScheduleWaits(f.pool, at.now);
      const queue = () =>
        withAutomationDispatch(() => runScheduleQueue(at.now));
      await Promise.all([queue(), queue()]);
    }
    if (!minutes) {
      const { rows } = await f.pool.query(
        "SELECT count(*)::int AS n,max(observed_since-due_at)::int AS late FROM lux_schedule_waits",
      );
      assert.deepEqual(rows[0], { n: 500, late: at.now - at.due });
    }
    const { rows } = await f.pool.query<{ owner: string; agent: string }>(
      `UPDATE lux_records SET data=data||'{"state":"completed"}'
       WHERE kind='run' AND data->>'state'<>'completed'
       RETURNING owner,data->>'agentId' AS agent`,
    );
    await f.pool.query("DELETE FROM lux_jobs");
    for (const { owner, agent } of rows) {
      assert.ok(!seen.has(agent), "a time started twice");
      seen.add(agent);
      turns.set(owner, turns.get(owner)! + 1);
      left.set(owner, left.get(owner)! - 1);
    }
    // No workspace is two starts behind another one.
    const waiting = [...left].filter(([, count]) => count);
    const behind = Math.min(...waiting.map(([owner]) => turns.get(owner)!));
    const ahead = Math.max(...others.map((w) => turns.get(w.owner)!));
    assert.ok(ahead - behind <= 1, `${ahead} and ${behind} at ${minutes}`);
    if (waiting.length > 1)
      assert.ok(
        turns.get(busy.owner)! - behind <= 1,
        `the busy workspace is ahead at ${minutes}`,
      );
    at.now += MINUTE;
  }
  t.diagnostic(`500 starts in ${minutes} minutes`);
  assert.equal(seen.size, 500);
  const { rows } = await f.pool.query(
    `SELECT count(*)::int AS agents,sum((data->>'scheduledRunsTotal')::int)::int AS starts,
       count(data->>'skippedScheduledRuns')::int AS skipped FROM lux_records WHERE kind='agent'`,
  );
  assert.deepEqual(rows[0], { agents: 500, starts: 500, skipped: 0 });
});
