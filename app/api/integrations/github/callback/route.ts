import { withIntegrationWorkspace } from "../../workspace-request";
import { withWorkspaceRequest } from "../../../../../src/workspace-request";
import { currentIdentity } from "../../../../identity";
import { NextRequest, NextResponse } from "next/server";
import { appOrigin } from "../../../../../src/agent-oauth";
import { ensure } from "../../../../../src/domain";
import {
  finishInstallation,
  githubReturnDestination,
} from "../../../../../src/github-deployments";
import { failure } from "../../../../../src/hosted-api";
import { PostgresStore } from "../../../../../src/postgres";
import { requireCurrentSchema } from "../../../../../src/schema";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

async function execute(request: NextRequest) {
  try {
    const identity = await currentIdentity();
    ensure(identity, "Sign in to connect GitHub.", 401);
    ensure(
      !request.nextUrl.searchParams.has("error"),
      "GitHub connection was not approved.",
      400,
    );
    const owner = await withWorkspaceRequest(
      request,
      identity.owner,
      undefined,
      async (context) => context.owner,
    );
    const store = new PostgresStore(owner);
    await requireCurrentSchema(store);
    const agentId = await finishInstallation(
      store,
      request.cookies.get("lux_github_install")?.value,
      request.nextUrl.searchParams.get("state"),
      request.nextUrl.searchParams.get("code"),
      identity.owner,
    );
    const destination = githubReturnDestination(
      agentId,
      request.cookies.get("lux_github_return")?.value,
    );
    const response = NextResponse.redirect(destination);
    response.cookies.set("lux_github_install", "", {
      httpOnly: true,
      secure: new URL(appOrigin()).protocol === "https:",
      sameSite: "lax",
      path: "/api/integrations/github",
      maxAge: 0,
    });
    response.cookies.set("lux_github_return", "", {
      httpOnly: true,
      secure: new URL(appOrigin()).protocol === "https:",
      sameSite: "lax",
      path: "/api/integrations/github",
      maxAge: 0,
    });
    return response;
  } catch (error) {
    return failure(error);
  }
}

export async function GET(request: NextRequest) {
  return withIntegrationWorkspace(request, () => execute(request));
}
