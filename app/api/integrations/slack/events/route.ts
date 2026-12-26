import { after } from "next/server";
import { failure, requestDiagnostics } from "../../../../../src/hosted-api";
import { answerSlackEvent } from "../../../../../src/slack-mention";
import { useAfterResponse } from "../../../../../src/after-response";

// Let shared code finish work after this route responds.
useAfterResponse(after);

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

async function execute(request: Request) {
  try {
    return await answerSlackEvent(request, after);
  } catch (error) {
    return failure(error);
  }
}

export function POST(request: Request) {
  return requestDiagnostics(request, () => execute(request));
}
