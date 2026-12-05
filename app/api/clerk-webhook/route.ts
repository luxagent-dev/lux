import { verifyWebhook } from "@clerk/nextjs/webhooks";
import type { NextRequest } from "next/server";
import { PostgresStore } from "../../../src/postgres";
import { requestAccountDeletion } from "../../../src/account-openai";
import { revokeActorWorkspaces } from "../../../src/workspaces";
export const runtime = "nodejs";
export async function POST(request: NextRequest) {
  let event;
  try {
    event = await verifyWebhook(request);
  } catch {
    return new Response("Invalid webhook signature.", { status: 400 });
  }
  if (event.type === "user.deleted" && event.data.id) {
    await revokeActorWorkspaces(`clerk:${event.data.id}`);
    await requestAccountDeletion(new PostgresStore(`clerk:${event.data.id}`));
  }
  return Response.json({ received: true });
}
