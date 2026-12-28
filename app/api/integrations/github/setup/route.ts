import { withIntegrationWorkspace } from "../../workspace-request";
import { withWorkspaceRequest } from "../../../../../src/workspace-request";
import { currentIdentity } from "../../../../identity";
import { NextRequest, NextResponse } from "next/server";
import { appOrigin } from "../../../../../src/agent-oauth";
import { signInFirst } from "../sign-in-first";
import {
  GITHUB_COOKIE_SECONDS,
  githubReturnDestination,
  installationAuthorization,
} from "../../../../../src/github-deployments";
import { failure } from "../../../../../src/hosted-api";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

async function execute(request: NextRequest) {
  try {
    const identity = await currentIdentity();
    if (!identity)
      return NextResponse.redirect(
        signInFirst(request.cookies.get("lux_github_return")?.value),
      );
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
    );
    const response = NextResponse.redirect(url);
    response.cookies.set("lux_github_install", cookie, {
      httpOnly: true,
      secure: new URL(appOrigin()).protocol === "https:",
      sameSite: "lax",
      path: "/api/integrations/github",
      maxAge: GITHUB_COOKIE_SECONDS,
    });
    return response;
  } catch (error) {
    failure(error);
    return NextResponse.redirect(
      githubReturnDestination(
        undefined,
        request.cookies.get("lux_github_return")?.value,
        "failed",
      ),
    );
  }
}

export async function GET(request: NextRequest) {
  return withIntegrationWorkspace(request, () => execute(request));
}
