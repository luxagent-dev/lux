// Start schedules the way one dispatch does: record what is due, then admit it.
import { withAutomationDispatch } from "../src/automation-grants.ts";
import { runScheduleQueue } from "../src/dispatch.ts";
import { enqueueScheduled } from "../src/hosted-runs.ts";
import { database, type PostgresStore } from "../src/postgres.ts";
import { captureScheduleWaits } from "../src/schedule-waits.ts";

// One schedule, without waiting for its turn.
export async function startScheduled(store: PostgresStore, id: string) {
  const captured = Date.now();
  await captureScheduleWaits(store, captured);
  await enqueueScheduled(store, id, captured);
}

// Everything that one dispatch of the queue does. Returns what it checked.
export async function scheduleTick(pool = database()) {
  const captured = Date.now();
  await captureScheduleWaits(pool, captured);
  return withAutomationDispatch(() => runScheduleQueue(captured));
}
