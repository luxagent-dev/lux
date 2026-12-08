import { after } from "next/server";
import {
  answerDiscordInteraction,
  verifyDiscordInteraction,
} from "../../../../../src/discord-interactions";
import { failure } from "../../../../../src/hosted-api";
import { flushTelemetry } from "../../../../../src/observability";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

export async function POST(request: Request) {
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
