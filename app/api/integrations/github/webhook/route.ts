import { after } from "next/server";
import { PostgresStore } from "../../../../../src/postgres";
import { requireCurrentSchema } from "../../../../../src/schema";
import {
  receiveGithubWebhook,
  verifyGithubWebhook,
} from "../../../../../src/github-deployments";
import { failure } from "../../../../../src/hosted-api";
import { useAfterResponse } from "../../../../../src/after-response";

// Let shared code finish work after this route responds.
useAfterResponse(after);

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

export async function POST(request: Request) {
  try {
    const body = Buffer.from(await request.arrayBuffer());
    if (body.length > 1000000)
      return new Response("Payload too large.", { status: 413 });
    if (!verifyGithubWebhook(body, request.headers.get("x-hub-signature-256")))
      return new Response("Invalid GitHub signature.", { status: 401 });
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
