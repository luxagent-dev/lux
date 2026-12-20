import { UserError } from "../../../src/domain.ts";
import { sessionRequest } from "../../../src/customer-requests";
import { verifiedAccountEmail } from "../../../src/customer-account";
import { after } from "next/server";
import { flushTelemetry } from "../../../src/observability";
import { currentIdentity } from "../../identity";
import {
  hostedAPI,
  failure,
  requestDiagnostics,
} from "../../../src/hosted-api";
import { useAfterResponse } from "../../../src/after-response";

// Let shared code finish work after this route responds.
useAfterResponse(after);
export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;
function handle(request: Request) {
  return requestDiagnostics(request, () => execute(request));
}
async function execute(request: Request) {
  after(flushTelemetry);
  try {
    const identity = await currentIdentity();
    if (!identity) return failure(new UserError("Sign in to continue.", 401));
    const path = new URL(request.url).pathname;
    const needsUser =
      path.startsWith("/api/workspace") ||
      path === "/api/findings/team/invites/accept" ||
      path === "/api/findings/workspaces" ||
      path === "/api/account/webhook/email" ||
      (path === "/api/account/webhook/recipients" &&
        request.method === "POST") ||
      (path === "/api/account/webhook" && request.method === "PUT");
    const email = needsUser
      ? await verifiedAccountEmail(identity.owner)
      : undefined;
    return await sessionRequest(
      request,
      identity.owner,
      (buffered, store) =>
        hostedAPI(buffered, identity.owner, undefined, store, {
          userId: identity.personId,
          ...(email ? { email } : {}),
        }),
      identity.sessionId,
    );
  } catch (error) {
    return failure(error);
  }
}
export {
  handle as GET,
  handle as POST,
  handle as PUT,
  handle as PATCH,
  handle as DELETE,
};
