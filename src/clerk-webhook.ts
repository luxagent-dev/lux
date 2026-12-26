import { personOwner } from "./identity.ts";
import { verifyWebhook } from "@clerk/backend/webhooks";
import * as z from "zod";
import { directoryNotification } from "./workspace-directory.ts";
import { revokeActorWorkspaces } from "./workspaces.ts";
import { requestAccountDeletion } from "./account-openai.ts";
import { PostgresStore } from "./postgres.ts";
import { endAdministratorAccess } from "./administrator-access.ts";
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
    // Each step runs although the other fails. An error makes Clerk repeat the
    // message, and both steps can run again.
    let failure: Error | undefined;
    for (const step of [
      () => revokeActorWorkspaces(owner),
      () => requestAccountDeletion(new PostgresStore(owner)),
    ])
      try {
        await step();
      } catch (error) {
        failure ??= error as Error;
      }
    if (failure) throw failure;
  }
  // A block is lasting. A lock after wrong passwords is temporary.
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
      await endAdministratorAccess(new PostgresStore(owner), owner);
  }
  return Response.json({ received: true });
}
