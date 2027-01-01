import { fixSettingsProject } from "../../../../../src/integration-workspace";
import { fixesPageFromQuery } from "../../../../../src/github-fixes";
import { withIntegrationWorkspace } from "../../workspace-request";
import { withWorkspaceRequest } from "../../../../../src/workspace-request";
import { currentIdentity } from "../../../../identity";
import { NextRequest, NextResponse } from "next/server";
import { appOrigin } from "../../../../../src/agent-oauth";
import { installationStart } from "../../../../../src/github-deployments";
import { failure } from "../../../../../src/hosted-api";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

async function execute(request: NextRequest) {
  try {
    const identity = await currentIdentity();
    if (!identity) return NextResponse.redirect(`${appOrigin()}/sign-in`);
    const workspace = await withWorkspaceRequest(
      request,
      identity.owner,
      undefined,
      async (context) => context.owner,
    );
    const page = request.nextUrl.searchParams.get("returnTo");
    const returnTo =
      page && fixSettingsProject(page)
        ? page
        : [
            "reviews",
            "checks",
            "repositories",
            "repositories-agents",
            "create-agent",
          ].find((item) => item === page);
    const restartFrom = request.nextUrl.searchParams.get("restartFrom");
    const { url, cookie } = installationStart(
      workspace,
      request.nextUrl.searchParams.get("agentId") || undefined,
      identity.owner,
      returnTo,
      restartFrom === "agent" || restartFrom === "finding"
        ? {
            kind: restartFrom,
            id: request.nextUrl.searchParams.get("restartId") ?? "",
          }
        : restartFrom === "agents" && returnTo === "repositories"
          ? { kind: "agents" }
          : undefined,
      fixesPageFromQuery(request.nextUrl.searchParams),
    );
    const response = NextResponse.redirect(url);
    response.cookies.set("lux_github_install", cookie, {
      httpOnly: true,
      secure: new URL(appOrigin()).protocol === "https:",
      sameSite: "lax",
      path: "/api/integrations/github",
      maxAge: 600,
    });
    // A cancellation may come back without state.
    response.cookies.set("lux_github_return", returnTo ?? "", {
      httpOnly: true,
      secure: new URL(appOrigin()).protocol === "https:",
      sameSite: "lax",
      path: "/api/integrations/github",
      maxAge: 600,
    });
    return response;
  } catch (error) {
    return failure(error);
  }
}

export async function GET(request: NextRequest) {
  return withIntegrationWorkspace(request, () => execute(request));
}
