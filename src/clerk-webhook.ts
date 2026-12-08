import { personOwner } from "./identity.ts";
import { verifyWebhook } from "@clerk/backend/webhooks";
import * as z from "zod";
import { directoryNotification } from "./workspace-directory.ts";
import { revokeActorWorkspaces } from "./workspaces.ts";
import { requestAccountDeletion } from "./account-openai.ts";
import { PostgresStore } from "./postgres.ts";
export async function clerkWebhook(request: Request) {
  let event;
  try {
    event = await verifyWebhook(request);
  } catch {
    return new Response("Invalid webhook signature.", { status: 400 });
  }
  const id = z.string().min(1).max(200).parse(request.headers.get("svix-id"));
  await directoryNotification(event.type, event.data, id);
  if (event.type === "user.deleted" && event.data.id) {
    const owner = personOwner(event.data.id, "clerk");
    await revokeActorWorkspaces(owner);
    await requestAccountDeletion(new PostgresStore(owner));
  }
  return Response.json({ received: true });
}
