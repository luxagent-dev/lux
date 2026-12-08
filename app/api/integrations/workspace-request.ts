import { currentIdentity } from "../../identity";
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
    const identity = await currentIdentity();
    if (!identity) return await work();
    return await withWorkspaceRequest(
      request,
      identity.owner,
      undefined,
      () => withCustomerOperation(work),
      identity.sessionId,
    );
  } catch (error) {
    return failure(error);
  }
}
