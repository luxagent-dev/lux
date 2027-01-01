import { withIntegrationWorkspace } from "../../workspace-request";
import {
  ConnectionRestart,
  connectionReturn,
} from "../../../../../src/integration-workspace";
import { withWorkspaceRequest } from "../../../../../src/workspace-request";
import { currentIdentity } from "../../../../identity";
import { NextRequest, NextResponse } from "next/server";
import { appOrigin } from "../../../../../src/agent-oauth";
import { ensure } from "../../../../../src/domain";
import {
  githubReturnDestination,
  installationAuthorization,
  installationState,
} from "../../../../../src/github-deployments";
import { failure } from "../../../../../src/hosted-api";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

async function execute(request: NextRequest) {
  const returnTo =
    connectionReturn("github", request.nextUrl.searchParams.get("state"))
      ?.returnTo ?? request.cookies.get("lux_github_return")?.value;
  try {
    const identity = await currentIdentity();
    ensure(identity, "Sign in to connect GitHub.", 401);
    const workspace = await withWorkspaceRequest(
      request,
      identity.owner,
      undefined,
      async (context) => context.owner,
    );
    if (
      request.nextUrl.searchParams.get("setup_action") === "request" &&
      !request.nextUrl.searchParams.has("installation_id")
    ) {
      installationState(
        request.cookies.get("lux_github_install")?.value,
        workspace,
        request.nextUrl.searchParams.get("state"),
        identity.owner,
      );
      const pending = githubReturnDestination(undefined, returnTo);
      pending.searchParams.set("github", "requested");
      return NextResponse.redirect(pending);
    }
    const { url, cookie } = installationAuthorization(
      request.cookies.get("lux_github_install")?.value,
      workspace,
      request.nextUrl.searchParams.get("state"),
      request.nextUrl.searchParams.get("installation_id"),
      identity.owner,
    );
    const response = NextResponse.redirect(url);
    response.cookies.set("lux_github_install", cookie, {
      httpOnly: true,
      secure: new URL(appOrigin()).protocol === "https:",
      sameSite: "lax",
      path: "/api/integrations/github",
      maxAge: 600,
    });
    return response;
  } catch (error) {
    if (error instanceof ConnectionRestart)
      return NextResponse.redirect(
        githubReturnDestination(undefined, returnTo, "restart"),
      );
    const refusal = failure(error);
    // Signing in comes first. Anything else can be tried again in Lux.
    return refusal.status === 401
      ? refusal
      : NextResponse.redirect(
          githubReturnDestination(undefined, returnTo, "failed"),
        );
  }
}

export async function GET(request: NextRequest) {
  return withIntegrationWorkspace(request, () => execute(request));
}
