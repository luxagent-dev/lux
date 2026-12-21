import { AsyncLocalStorage } from "node:async_hooks";
import { waitUntil } from "@vercel/functions";
import { log } from "./operational-logs.ts";
import {
  readOperationsRecord,
  writeOperationsRecord,
} from "./evidence-bucket.ts";

// The minute cron decides whether to open the database. An open connection
// keeps the database compute awake, so a tick that finds nothing to do still
// costs about five minutes of compute. Most ticks find nothing.
//
// Pace is calculated from two stored facts, never kept as a separate flag:
//   idle record    written by a full tick that found no work: {since, until}
//   write marker   written after any database write outside the dispatcher: {at}
//
// | Facts at tick start                          | Pace  | Tick          |
// | no idle record, or now >= until              | due   | full          |
// | write marker at > since - clock allowance    | due   | full          |
// | no cron secret or bucket; storage unreadable | due   | full          |
// | otherwise                                    | idle  | skip database |
//
// A full tick writes a new idle record only when it changed nothing, logged no
// error, and the earliest timed work is more than 90 seconds away. Any other
// full tick leaves the old record, which stays due because its write marker or
// deadline already made it due. So work can wait only for a write marker that
// failed to save, and never past the six-hour limit.
export const IDLE_LIMIT_MS = 6 * 60 * 60 * 1000;
const CLOCK_ALLOWANCE_MS = 2000;
const MIN_IDLE_MS = 90_000;
const IDLE_RECORD = "dispatch-idle";
const WRITE_MARKER = "database-writes";

export interface IdleRecord<Health = unknown> {
  version: 1;
  since: number;
  until: number;
  health: Health;
}
export type Pace<Health = unknown> =
  | { state: "idle"; record: IdleRecord<Health> }
  | {
      state: "due";
      reason: "storage" | "deadline" | "writes";
      // The last write outside the dispatcher, when known.
      writtenAt?: number;
    };

// Pacing needs the minute cron and storage to keep its records in. Processes
// without the cron, such as workers and tests, never read a marker.
function pacing() {
  return Boolean(process.env.S3_BUCKET && process.env.CRON_SECRET);
}

// Writes that are not new work for the dispatcher. Its own writes are its
// work: they count toward its tick but set no marker. Bookkeeping, such as a
// liveness time that nothing waits on, neither counts nor sets a marker.
const writer = new AsyncLocalStorage<"dispatcher" | "bookkeeping">();
export function asDispatcher<T>(work: () => Promise<T>) {
  return writer.run("dispatcher", work);
}
// Only for writes that no dispatcher step reads to decide what to do.
export function asBookkeeping<T>(work: () => Promise<T>) {
  return writer.run("bookkeeping", work);
}
export const bookkeeping = () => writer.getStore() === "bookkeeping";

let rowsChanged = 0;
// Rows changed by this process. A tick compares it before and after its work.
export function changedRows() {
  return rowsChanged;
}

let saving: Promise<void> = Promise.resolve();
let queued = false;
// Call after rows changed and committed. Outside the dispatcher, record the
// time so the next tick runs. The request stays open until the marker saves.
export function noteChangedRows(count: number) {
  if (!count || bookkeeping()) return;
  rowsChanged += count;
  if (writer.getStore() || !pacing()) return;
  const marker = saveWriteMarker();
  try {
    waitUntil(marker);
  } catch {
    // Outside Vercel the process keeps running until the marker saves.
  }
}
function saveWriteMarker() {
  // A save that has not started yet records a later time, which covers this write.
  if (queued) return saving;
  queued = true;
  saving = saving.then(async () => {
    queued = false;
    try {
      await writeOperationsRecord(WRITE_MARKER, { at: Date.now() });
    } catch (error) {
      log.error(
        "The database write marker was not saved. Waiting work runs at the next due time.",
        error,
      );
    }
  });
  return saving;
}

const time = (value: unknown) =>
  typeof value === "number" && Number.isFinite(value) ? value : undefined;

export async function dispatchPace<Health>(
  now = Date.now(),
): Promise<Pace<Health>> {
  if (!pacing()) return { state: "due", reason: "storage" };
  try {
    const [record, marker] = await Promise.all([
      readOperationsRecord<IdleRecord<Health>>(IDLE_RECORD),
      readOperationsRecord<{ at: unknown }>(WRITE_MARKER),
    ]);
    const since = time(record?.since),
      until = time(record?.until),
      writtenAt = time(marker?.at);
    if (
      record?.version !== 1 ||
      since === undefined ||
      until === undefined ||
      now >= until ||
      until > since + IDLE_LIMIT_MS
    )
      return { state: "due", reason: "deadline", writtenAt };
    if (writtenAt !== undefined && writtenAt > since - CLOCK_ALLOWANCE_MS)
      return { state: "due", reason: "writes", writtenAt };
    return { state: "idle", record };
  } catch (error) {
    log.error("Dispatch pace could not be read. Running a full tick.", error);
    return { state: "due", reason: "storage" };
  }
}

// since: when a quiet tick started. nextDueAt: its earliest timed work, or null.
// Returns when the cron may next skip the database until, or undefined when
// work is too close to be worth sleeping.
export function idleUntil(
  since: number,
  nextDueAt: number | null,
  now = Date.now(),
) {
  if (!pacing()) return undefined;
  const until = Math.min(nextDueAt ?? Infinity, since + IDLE_LIMIT_MS);
  return until - now >= MIN_IDLE_MS ? until : undefined;
}
export async function saveIdleRecord<Health>(
  record: Omit<IdleRecord<Health>, "version">,
) {
  await writeOperationsRecord(IDLE_RECORD, { version: 1, ...record });
}
