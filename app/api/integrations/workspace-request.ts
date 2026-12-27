import type { NextRequest } from "next/server";
import {
  integrationRequest,
  connectionDestination,
} from "../../../src/integration-workspace";
import { PostgresStore } from "../../../src/postgres";
import { appOrigin } from "../../../src/agent-oauth";
import { currentIdentity } from "../../identity";
import { withWorkspaceRequest } from "../../../src/workspace-request";
import { withCustomerOperation } from "../../../src/account-status";
import { failure, requestDiagnostics } from "../../../src/hosted-api";

// Keep the grant active for the complete OAuth operation. Credential writes
// recheck membership under the workspace lock after external responses arrive.
export function withIntegrationWorkspace(
  request: NextRequest,
  work: () => Promise<Response>,
) {
  return requestDiagnostics(request, () => withWorkspace(request, work));
}
async function withWorkspace(
  request: NextRequest,
  work: () => Promise<Response>,
) {
  try {
    const identity = await currentIdentity();
    if (!identity) return await work();
    return await withWorkspaceRequest(
      integrationRequest(request, (name) => request.cookies.get(name)?.value),
      identity.owner,
      undefined,
      async ({ owner }) => {
        const response = await withCustomerOperation(work);
        const location = response.headers.get("location");
        if (!location) return response;
        const target = new URL(location, appOrigin());
        if (
          target.origin === new URL(appOrigin()).origin &&
          target.pathname === "/" &&
          target.hash
        ) {
          const store = new PostgresStore(owner);
          const slug = (
            await store.query("SELECT lux_workspace_slug($1) AS slug", [owner])
          ).rows[0].slug;
          response.headers.set(
            "Location",
            connectionDestination(target, slug).href,
          );
        }
        return response;
      },
      identity.sessionId,
    );
  } catch (error) {
    return failure(error);
  }
}
