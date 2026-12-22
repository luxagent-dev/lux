import { after } from "next/server";
import { PostgresStore } from "../../../../../src/postgres";
import { requireCurrentSchema } from "../../../../../src/schema";
import {
  receiveGithubWebhook,
  verifyGithubWebhook,
} from "../../../../../src/github-deployments";
import {
  failure,
  refusal,
  requestDiagnostics,
} from "../../../../../src/hosted-api";
import { useAfterResponse } from "../../../../../src/after-response";

// Let shared code finish work after this route responds.
useAfterResponse(after);

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

async function execute(request: Request) {
  try {
    const body = Buffer.from(await request.arrayBuffer());
    if (body.length > 1000000) return refusal("Payload too large.", 413);
    if (!verifyGithubWebhook(body, request.headers.get("x-hub-signature-256")))
      return refusal("Invalid GitHub signature.", 401);
    const store = new PostgresStore("__github__");
    await requireCurrentSchema(store);
    await receiveGithubWebhook(
      store,
      request.headers.get("x-github-event"),
      JSON.parse(body.toString()),
    );
    return Response.json({ received: true });
  } catch (error) {
    return failure(error);
  }
}

export function POST(request: Request) {
  return requestDiagnostics(request, () => execute(request));
}
