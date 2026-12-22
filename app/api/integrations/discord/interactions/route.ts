import { after } from "next/server";
import {
  answerDiscordInteraction,
  verifyDiscordInteraction,
} from "../../../../../src/discord-interactions";
import { failure, requestDiagnostics } from "../../../../../src/hosted-api";
import { flushTelemetry } from "../../../../../src/observability";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

async function execute(request: Request) {
  after(flushTelemetry);
  try {
    const interaction = await verifyDiscordInteraction(request);
    return Response.json(
      await answerDiscordInteraction(interaction, (work) => after(work)),
    );
  } catch (error) {
    return failure(error);
  }
}

export function POST(request: Request) {
  return requestDiagnostics(request, () => execute(request));
}
