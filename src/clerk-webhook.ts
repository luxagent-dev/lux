import { personOwner } from "./identity.ts";
import { verifyWebhook } from "@clerk/backend/webhooks";
import * as z from "zod";
import { directoryNotification } from "./workspace-directory.ts";
import { revokeActorWorkspaces } from "./workspaces.ts";
import { requestAccountDeletion } from "./account-openai.ts";
import { PostgresStore } from "./postgres.ts";
import { cancelInvitationsFrom } from "./invitation-access.ts";
import { refusal } from "./hosted-api.ts";
export async function clerkWebhook(request: Request) {
  let event;
  try {
    event = await verifyWebhook(request);
  } catch {
    return refusal("Invalid webhook signature.", 400);
  }
  const id = z.string().min(1).max(200).parse(request.headers.get("svix-id"));
  await directoryNotification(event.type, event.data, id);
  if (event.type === "user.deleted" && event.data.id) {
    const owner = personOwner(event.data.id, "clerk");
    await revokeActorWorkspaces(owner);
    await requestAccountDeletion(new PostgresStore(owner));
  }
  // A blocked account keeps its memberships but loses its open invitations. A
  // lock after wrong passwords is temporary, so it only pauses them.
  if (event.type === "user.updated") {
    const user = z
      .object({
        id: z.string(),
        banned: z.boolean().optional(),
        deprovisioned: z.boolean().optional(),
      })
      .parse(event.data);
    const owner = personOwner(user.id, "clerk");
    if (user.banned || user.deprovisioned)
      await cancelInvitationsFrom(new PostgresStore(owner), owner);
  }
  return Response.json({ received: true });
}
