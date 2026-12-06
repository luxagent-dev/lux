import { UserError } from "../../../src/domain.ts";
import { sessionRequest } from "../../../src/customer-requests";
import { after } from "next/server";
import { flushTelemetry } from "../../../src/observability";
import { auth, currentUser } from "@clerk/nextjs/server";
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
    const { userId, sessionId } = await auth();
    if (!userId) return failure(new UserError("Sign in to continue.", 401));
    const path = new URL(request.url).pathname;
    const needsUser =
      path.startsWith("/api/workspace") ||
      path === "/api/findings/team/invites/accept" ||
      path === "/api/findings/workspaces" ||
      path === "/api/account/webhook/email" ||
      (path === "/api/account/webhook" && request.method === "PUT");
    const user = needsUser ? await currentUser() : null;
    const primaryEmail = user?.emailAddresses.find(
      (email) =>
        email.id === user.primaryEmailAddressId &&
        email.verification?.status === "verified",
    )?.emailAddress;
    return await sessionRequest(
      request,
      `clerk:${userId}`,
      (buffered, store) =>
        hostedAPI(buffered, `clerk:${userId}`, undefined, store, {
          userId,
          ...(primaryEmail ? { email: primaryEmail } : {}),
        }),
      sessionId || undefined,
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
