import { NextResponse, type NextRequest } from "next/server";
import {
  ConnectionRestart,
  integrationRequest,
  connectionDestination,
  connectionReturn,
} from "../../../src/integration-workspace";
import { UserError } from "../../../src/user-error";
import { PostgresStore } from "../../../src/postgres";
import { appOrigin } from "../../../src/agent-oauth";
import { currentIdentity } from "../../identity";
import { withWorkspaceRequest } from "../../../src/workspace-request";
import { withCustomerOperation } from "../../../src/account-status";
import { failure, requestDiagnostics } from "../../../src/hosted-api";

export function connectionFailure(
  error: unknown,
  provider: "github" | "linear",
) {
  if (error instanceof ConnectionRestart)
    return NextResponse.redirect(`${appOrigin()}/?${provider}=restart#agents`);
  return failure(error);
}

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
    const selected = integrationRequest(
      request,
      (name) => request.cookies.get(name)?.value,
      identity.owner,
    );
    return await withWorkspaceRequest(
      selected,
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
          const provider =
            target.searchParams.get("github") === "restart"
              ? "github"
              : target.searchParams.has("linear")
                ? "linear"
                : undefined;
          const attempt =
            provider &&
            connectionReturn(
              provider,
              request.nextUrl.searchParams.get("state"),
            );
          response.headers.set(
            "Location",
            connectionDestination(
              target,
              slug,
              attempt?.actor === identity.owner && attempt.owner === owner
                ? attempt
                : undefined,
            ).href,
          );
        }
        return response;
      },
      identity.sessionId,
    ).catch(async (error: unknown) => {
      const provider = request.nextUrl.pathname.match(
        /^\/api\/integrations\/(github|linear)\/(setup|callback)$/,
      )?.[1];
      const workspace = selected.headers.get("x-lux-workspace");
      if (
        !provider ||
        !workspace ||
        !(error instanceof UserError) ||
        error.status !== 403
      )
        throw error;
      // Check workspace read permission before looking up the return address.
      const read = new Request(new URL("/api/state", appOrigin()), {
        headers: { "x-lux-workspace": workspace },
      });
      const redirect = await withWorkspaceRequest(
        read,
        identity.owner,
        undefined,
        async ({ owner, scopes }) => {
          if (scopes.includes("credentials")) return;
          const store = new PostgresStore(owner);
          const slug = (
            await store.query(
              `SELECT lux_workspace_slug(m.owner) AS slug FROM lux_workspace_members m
             JOIN lux_workspaces w USING(owner)
             WHERE m.owner=$1 AND m.actor=$2 AND m.revoked_at IS NULL AND w.deleted_at IS NULL`,
              [owner, identity.owner],
            )
          ).rows[0]?.slug;
          if (!slug) return;
          return NextResponse.redirect(
            new URL(
              "/" + slug + "/agents?" + provider + "=restart",
              appOrigin(),
            ),
          );
        },
        identity.sessionId,
      );
      // Throw outside the read grant so only the original refusal is audited.
      if (!redirect) throw error;
      return redirect;
    });
  } catch (error) {
    return failure(error);
  }
}
