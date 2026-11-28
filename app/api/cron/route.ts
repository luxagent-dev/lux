import { operationalHealth } from "../../../src/operation-backlog";
import { PostgresStore } from "../../../src/postgres";
import { log } from "../../../src/operational-logs.ts";
import { reportCronHeartbeat } from "../../../src/monitoring";
import { after } from "next/server";
import { flushTelemetry } from "../../../src/observability";
import { timingSafeEqual } from "node:crypto";
import { dispatch } from "../../../src/dispatch";
import { failure } from "../../../src/hosted-api";
export const runtime = "nodejs";
export const maxDuration = 60;
export async function GET(request: Request) {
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
    const result = await dispatch();
    const health = await operationalHealth(new PostgresStore("__operations__"));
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
    if (health.status === "healthy")
      after(async () => {
        const heartbeat = await reportCronHeartbeat();
        if (heartbeat === "failed" || heartbeat === "invalid")
          log.error("Cron heartbeat could not be delivered.");
      });
    return Response.json({ ...result, health: health.status });
  } catch (error) {
    return failure(error);
  }
}
