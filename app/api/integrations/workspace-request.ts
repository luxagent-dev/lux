import { currentIdentity } from "../../identity";
import { withWorkspaceRequest } from "../../../src/workspace-request";
import { withCustomerOperation } from "../../../src/account-status";
import { failure, requestDiagnostics } from "../../../src/hosted-api";

// Keep the grant active for the complete OAuth operation. Credential writes
// recheck membership under the workspace lock after external responses arrive.
export function withIntegrationWorkspace(
  request: Request,
  work: () => Promise<Response>,
) {
  return requestDiagnostics(request, () => withWorkspace(request, work));
}
async function withWorkspace(request: Request, work: () => Promise<Response>) {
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
