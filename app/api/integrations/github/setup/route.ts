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
