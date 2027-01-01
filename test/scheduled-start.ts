// Start schedules the way one dispatch does: record what is due, then admit it.
import { withAutomationDispatch } from "../src/automation-grants.ts";
import { runScheduleQueue } from "../src/dispatch.ts";
import { enqueueScheduled } from "../src/hosted-runs.ts";
import { database, type PostgresStore } from "../src/postgres.ts";
import { captureScheduleWaits } from "../src/schedule-waits.ts";

// One schedule, without waiting for its turn. Calls made together share one
// record of what is due. A later call waits for them, as a new record would
// replace theirs. The lock on dispatch does this in production.
let recording: Promise<number> | undefined;
let running: Promise<unknown> = Promise.resolve();
export async function startScheduled(store: PostgresStore, id: string) {
  recording ??= running.then(async () => {
    recording = undefined;
    const captured = Date.now();
    await captureScheduleWaits(store, captured);
    return captured;
  });
  const started = recording.then((captured) =>
    enqueueScheduled(store, id, captured),
  );
  running = Promise.allSettled([running, started]);
  await started;
}

// Everything that one dispatch of the queue does. Returns what it checked.
export async function scheduleTick(pool = database()) {
  const captured = Date.now();
  await captureScheduleWaits(pool, captured);
  return withAutomationDispatch(() => runScheduleQueue(captured));
}
