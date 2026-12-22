import { clerkWebhook } from "../../../src/clerk-webhook";
import { requestDiagnostics } from "../../../src/hosted-api";
import { identityKind } from "../../../src/identity.ts";
export const runtime = "nodejs";
// Only a server that signs people in with Clerk receives its account events.
export const POST = (request: Request) =>
  identityKind() === "clerk"
    ? requestDiagnostics(request, () => clerkWebhook(request))
    : new Response("Not found", { status: 404 });
