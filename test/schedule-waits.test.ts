// A retry, an edit or a dispatch gap can make an old observation look timely.
// Recording a wait must never start work, hide the next wake or keep a deleted
// account's schedule. Use the same agent ID in two different workspaces.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { requestAccountDeletion } from "../src/account-openai.ts";
import { dispatchTick, nextDispatchDue } from "../src/dispatch.ts";
import { agentSchema, projectSchema } from "../src/domain.ts";
import { PostgresStore } from "../src/postgres.ts";
import { captureScheduleWaits } from "../src/schedule-waits.ts";
import { noHostedWorkers } from "../src/worker-host.ts";
import { pageFixture, person } from "./page-fixture.ts";

test("only uninterrupted checks of the same schedule share a wait", async (t) => {
  const f = await pageFixture();
  t.after(() => f.close());
  await checkDispatch(f);
  await checkObservations(f);
});

async function checkDispatch(f: Awaited<ReturnType<typeof pageFixture>>) {
  const { pool } = f;
  const personal = new PostgresStore(person(), pool);
  const project = await personal.insert(
    "project",
    projectSchema.parse({ origin: "https://example.test" }),
  );
  const ended = await personal.insert("agent", {
    ...agentSchema.parse({
      projectId: project.id,
      cronExpression: "0 9 * * *",
      scheduleEndAt: new Date(Date.now() - 1000).toISOString(),
    }),
    nextRunAt: Date.now() - 2000,
  });
  await dispatchTick(noHostedWorkers, undefined, false);
  assert.equal(
    (await pool.query("SELECT FROM lux_schedule_waits")).rowCount,
    0,
  );
  await dispatchTick(noHostedWorkers);
  assert.equal(
    (await pool.query("SELECT agent_id FROM lux_schedule_waits")).rows[0]
      ?.agent_id,
    ended.id,
  );
  assert.equal((await personal.get("agent", ended.id)).nextRunAt, undefined);
  assert.equal((await dispatchTick(noHostedWorkers)).quiet, true);
  assert.equal(
    (await pool.query("SELECT FROM lux_schedule_waits")).rowCount,
    0,
  );
  // Without records nothing starts or ends. The next dispatch catches up.
  await personal.update("agent", ended.id, {
    cronExpression: "0 9 * * *",
    nextRunAt: Date.now() - 2000,
  });
  await pool.query(
    "ALTER TABLE lux_schedule_waits RENAME TO unavailable_waits",
  );
  await dispatchTick(noHostedWorkers);
  assert.ok((await personal.get("agent", ended.id)).nextRunAt);
  await pool.query(
    "ALTER TABLE unavailable_waits RENAME TO lux_schedule_waits",
  );
  await dispatchTick(noHostedWorkers);
  assert.equal((await personal.get("agent", ended.id)).nextRunAt, undefined);
}

async function checkObservations(f: Awaited<ReturnType<typeof pageFixture>>) {
  const { pool, workspace, store } = f;
  const owner = person();
  const due = Date.now();
  const schedule = { cronExpression: "0 9 * * *", nextRunAt: due };
  const id = await f.save("agent", schedule);
  await pool.query(
    "INSERT INTO lux_records(owner,kind,id,data) VALUES($1,'agent',$2,$3)",
    [owner, id, { id, ...schedule }],
  );
  const future = await f.save("agent", {
    intervalMinutes: 60,
    nextRunAt: due + 3600000,
  });
  const waits = async () =>
    (
      await pool.query(
        "SELECT owner, agent_id, due_at, observed_since, checked_at FROM lux_schedule_waits ORDER BY owner",
      )
    ).rows;
  const original = await store.get("agent", id);
  await captureScheduleWaits(pool, due);
  const first = await waits();
  assert.equal(first.length, 2);
  assert.deepEqual(
    first.map((row) => row.owner),
    [owner, workspace],
  );
  for (const row of first) {
    assert.equal(row.agent_id, id);
    assert.equal(Number(row.due_at), due);
    assert.equal(Number(row.observed_since), due);
  }
  assert.deepEqual(await store.get("agent", id), original);
  assert.equal(await nextDispatchDue(null), due);
  assert.equal(
    (await pool.query("SELECT FROM lux_records WHERE kind='run'")).rowCount,
    0,
  );

  await store.update("agent", id, {
    scheduleWaitingSince: due,
    nextRunAt: due + 30000,
    scheduleBranchRetryAt: due + 30000,
  });
  await captureScheduleWaits(pool, due);
  assert.deepEqual(await waits(), first);
  const writer = await pool.connect();
  try {
    await writer.query("BEGIN");
    await writer.query(
      "SELECT FROM lux_records WHERE owner=$1 AND id=$2 FOR UPDATE",
      [owner, id],
    );
    await captureScheduleWaits(pool, due + 60000);
    const locked = await waits();
    assert.equal(Number(locked[0]!.checked_at), due);
    assert.equal(Number(locked[1]!.checked_at), due + 60000);
  } finally {
    await writer.query("ROLLBACK");
    writer.release();
  }
  await captureScheduleWaits(pool, due + 120000);
  const retry = (await waits())[1]!;
  assert.equal(Number(retry.observed_since), due);
  assert.equal(Number(retry.due_at), due);
  await store.update("agent", id, { schedulePaymentMethod: "prepaid" });
  await captureScheduleWaits(pool, due + 180000);
  // An edit at the same time keeps the wait.
  for (const row of await waits()) {
    assert.equal(Number(row.observed_since), due);
    assert.equal(Number(row.checked_at), due + 180000);
  }
  // A writer that holds a record holds up only that record.
  const keeper = await pool.connect();
  try {
    await keeper.query("BEGIN");
    await keeper.query(
      "SELECT FROM lux_schedule_waits WHERE owner=$1 FOR UPDATE",
      [workspace],
    );
    await captureScheduleWaits(pool, due + 240000);
  } finally {
    await keeper.query("ROLLBACK");
    keeper.release();
  }
  assert.deepEqual(
    (await waits()).map((row) => Number(row.checked_at)),
    [due + 240000, due + 180000],
  );
  // One missed dispatch keeps the wait. A longer gap does not.
  await captureScheduleWaits(pool, due + 390000);
  assert.equal(Number((await waits())[0]!.observed_since), due);
  await captureScheduleWaits(pool, due + 540001);
  assert.equal(Number((await waits())[0]!.observed_since), due + 540001);
  // An older release could move the time and leave its wait behind. The wait
  // does not count for the new time, a day later or an hour later.
  for (const age of [86400000, 3600000]) {
    const next = due + 540001;
    await store.update("agent", id, {
      nextRunAt: next,
      scheduleWaitingSince: next - age,
    });
    await captureScheduleWaits(pool, next);
    assert.equal(Number((await waits())[1]!.due_at), next);
  }
  await requestAccountDeletion(new PostgresStore(owner, pool));
  assert.deepEqual(
    (await waits()).map((row) => row.owner),
    [workspace],
  );

  await store.update("agent", id, { archivedAt: new Date().toISOString() });
  await captureScheduleWaits(pool, due + 600000);
  assert.deepEqual(await waits(), []);
  const disabled = await f.save("agent", schedule);
  await captureScheduleWaits(pool, due + 660000);
  assert.equal((await waits())[0]!.agent_id, disabled);
  await store.update("agent", disabled, {
    cronExpression: undefined,
    intervalMinutes: 0,
  });
  await captureScheduleWaits(pool, due + 720000);
  assert.deepEqual(await waits(), []);
  await captureScheduleWaits(pool, due + 3600000);
  assert.equal((await waits())[0]!.agent_id, future);
  await pool.query("DELETE FROM lux_records WHERE owner=$1 AND id=$2", [
    workspace,
    future,
  ]);
  assert.deepEqual(await waits(), []);
  await f.save("agent", schedule);
  await captureScheduleWaits(pool, due + 3600000);
  assert.equal((await waits()).length, 1);
  await pool.query(
    "UPDATE lux_workspaces SET deleted_at=now() WHERE owner=$1",
    [workspace],
  );
  await captureScheduleWaits(pool, due + 3660000);
  assert.deepEqual(await waits(), []);

  // A company deletion also cascades when its agent records still exist.
  const company = "workspace:" + randomUUID();
  await pool.query(
    "INSERT INTO lux_workspaces(owner,name,owner_actor) VALUES($1,'Acme',$2)",
    [company, person()],
  );
  await f.save("agent", schedule, company);
  await captureScheduleWaits(pool, due + 3660000);
  assert.equal((await waits()).length, 1);
  await pool.query("DELETE FROM lux_workspaces WHERE owner=$1", [company]);
  assert.deepEqual(await waits(), []);
}
