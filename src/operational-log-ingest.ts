import * as z from "zod";
import { operationalLogs, withLogContext } from "./operational-logs.ts";
import type { LogContext } from "./operational-logs.ts";
import { verifyDiscordRequest } from "./discord-action-request.ts";
import { admitOperationalUsage } from "./operator-logs.ts";
import type { PostgresStore } from "./postgres.ts";

const eventSchema = z
  .object({
    _time: z.iso.datetime(),
    id: z.uuid(),
    level: z.enum(["debug", "info", "warn", "error"]),
    message: z.string().max(6000),
    detail: z.unknown().optional(),
    error: z.unknown().optional(),
    runId: z.uuid().optional(),
    requestId: z.string().max(160).optional(),
  })
  .strip();
export const logBatchSchema = z.array(eventSchema).min(1).max(32);
export async function ingestDiscordLogs(
  request: Request,
  store: Pick<PostgresStore, "query">,
) {
  const events = logBatchSchema.parse(
    await verifyDiscordRequest(request, 120000),
  );
  await admitOperationalUsage(store, "discord-logs", events.length, 120, 10000);
  return receiveOperationalLogs(events, { service: "lux-discord" });
}
export function receiveOperationalLogs(raw: unknown, trusted: LogContext) {
  const events = logBatchSchema.parse(raw);
  const before = operationalLogs().status();
  for (const event of events)
    withLogContext({ runId: event.runId, ...trusted }, () =>
      operationalLogs().emit(event.level, event.message, {
        sourceEventId: event.id,
        sourceTime: event._time,
        ...(event.error ? { error: event.error } : {}),
        ...(event.detail ? { detail: event.detail } : {}),
      }),
    );
  const after = operationalLogs().status();
  return {
    received: events.length,
    accepted: after.accepted - before.accepted,
    dropped: after.dropped - before.dropped,
  };
}
