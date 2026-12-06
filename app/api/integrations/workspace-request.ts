import { auth } from "@clerk/nextjs/server";
import { withWorkspaceRequest } from "../../../src/workspace-request";
import { withCustomerOperation } from "../../../src/account-status";
import { failure } from "../../../src/hosted-api";

// Keep the grant active for the complete OAuth operation. Credential writes
// recheck membership under the workspace lock after external responses arrive.
export async function withIntegrationWorkspace(
  request: Request,
  work: () => Promise<Response>,
) {
  try {
    const { userId, sessionId } = await auth();
    if (!userId) return await work();
    return await withWorkspaceRequest(
      request,
      `clerk:${userId}`,
      undefined,
      () => withCustomerOperation(work),
      sessionId || undefined,
    );
  } catch (error) {
    return failure(error);
  }
}
