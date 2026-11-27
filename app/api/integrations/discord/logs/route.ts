import { after } from "next/server";
import { ingestDiscordLogs } from "../../../../../src/operational-log-ingest";
import { database } from "../../../../../src/postgres";
import { failure } from "../../../../../src/hosted-api";
import { flushTelemetry } from "../../../../../src/observability";

export const runtime = "nodejs";
export const maxDuration = 10;
export async function POST(request: Request) {
  after(flushTelemetry);
  try {
    return Response.json(await ingestDiscordLogs(request, database()), {
      headers: { "Cache-Control": "no-store" },
    });
  } catch (error) {
    return failure(error);
  }
}
