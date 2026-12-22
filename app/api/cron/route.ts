import { operationalHealth, recordIdle } from "../../../src/operation-backlog";
import { PostgresStore } from "../../../src/postgres";
import { log } from "../../../src/operational-logs.ts";
import {
  heartbeatProblem,
  reportOperationalHeartbeat,
} from "../../../src/monitoring";
import { after } from "next/server";
import { flushTelemetry } from "../../../src/observability";
import { timingSafeEqual } from "node:crypto";
import { dispatchTick, nextDispatchDue } from "../../../src/dispatch";
import { watchRunningRuns } from "../../../src/vanilla";
import {
  asDispatcher,
  dispatchPace,
  idleUntil,
  saveIdleRecord,
} from "../../../src/dispatch-pacing";
import { failure, requestDiagnostics } from "../../../src/hosted-api";
import { useAfterResponse } from "../../../src/after-response";

// Let shared code finish work after this route responds.
useAfterResponse(after);
export const runtime = "nodejs";
// The watch almost reaches the next tick. The last run it finds then has 20
// seconds to close.
export const maxDuration = 75;
const WATCH_MS = 55_000;
export function GET(request: Request) {
  return requestDiagnostics(request, () => execute(request));
}
async function execute(request: Request) {
  after(flushTelemetry);
  const actual = Buffer.from(request.headers.get("authorization") || ""),
    expected = Buffer.from(`Bearer ${process.env.CRON_SECRET || ""}`);
  if (
    !process.env.CRON_SECRET ||
    actual.length !== expected.length ||
    !timingSafeEqual(actual, expected)
  )
    return new Response("Unauthorized", { status: 401 });
  try {
    const pace = await dispatchPace<Health>();
    if (pace.state === "idle") {
      // Nothing is due and nothing was written, so leave the database asleep.
      const { until, health } = pace.record;
      log.info("dispatch.idle", { until: new Date(until).toISOString() });
      after(() => heartbeat(health));
      return Response.json({ processed: 0, idle: true, health: health.status });
    }
    return await asDispatcher(() => tick(pace.reason, pace.writtenAt));
  } catch (error) {
    return failure(error);
  }
}
type Health = Awaited<ReturnType<typeof operationalHealth>>;
async function heartbeat(health: Health) {
  const problem = heartbeatProblem(await reportOperationalHeartbeat(health));
  if (problem) log.error(problem);
}
async function tick(reason: string, writtenAt: number | undefined) {
  const since = Date.now();
  const store = new PostgresStore("__operations__");
  const { result, quiet } = await dispatchTick();
  const health = await operationalHealth(store);
  if (quiet) {
    const until = idleUntil(
      since,
      await nextDispatchDue(writtenAt ? new Date(writtenAt) : null),
    );
    if (until)
      try {
        await recordIdle(store, until);
        await saveIdleRecord({ since, until, health });
      } catch (error) {
        // Without a saved idle record the next tick simply runs.
        log.error("The dispatcher could not record that it is idle.", error);
      }
  }
  log.info("operations.health", {
    status: health.status,
    reconciliation: health.reconciliation,
    backlogs: health.backlogs.map(
      ({ stage, pending, overdue, oldestAgeSeconds }) => ({
        stage,
        pending,
        overdue,
        oldestAgeSeconds,
      }),
    ),
  });
  after(() => heartbeat(health));
  after(async () => {
    try {
      await watchRunningRuns(since + WATCH_MS);
    } catch (error) {
      log.error("Running agents could not be watched between ticks.", error);
    }
    await flushTelemetry();
  });
  return Response.json({
    ...result,
    quiet,
    due: reason,
    health: health.status,
  });
}
