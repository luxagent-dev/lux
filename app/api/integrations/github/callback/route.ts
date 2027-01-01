import { githubSuccess } from "../../../../../src/github-success";
import { failure } from "../../../../../src/hosted-api";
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
  finishInstallation,
  installationState,
  githubReturnDestination,
} from "../../../../../src/github-deployments";
import { PostgresStore } from "../../../../../src/postgres";
import { requireCurrentSchema } from "../../../../../src/schema";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

async function execute(request: NextRequest) {
  const returnTo =
    connectionReturn("github", request.nextUrl.searchParams.get("state"))
      ?.returnTo ?? request.cookies.get("lux_github_return")?.value;
  try {
    const identity = await currentIdentity();
    ensure(identity, "Sign in to connect GitHub.", 401);
    const owner = await withWorkspaceRequest(
      request,
      identity.owner,
      undefined,
      async (context) => context.owner,
    );
    if (request.nextUrl.searchParams.has("error")) {
      const cancelled = githubReturnDestination(
        undefined,
        returnTo,
        "cancelled",
      );
      const state = request.nextUrl.searchParams.get("state");
      if (!state) return NextResponse.redirect(cancelled);
      installationState(
        request.cookies.get("lux_github_install")?.value,
        owner,
        state,
        identity.owner,
      );
      return goTo(cancelled);
    }
    const store = new PostgresStore(owner);
    await requireCurrentSchema(store);
    const agentId = await finishInstallation(
      store,
      request.cookies.get("lux_github_install")?.value,
      request.nextUrl.searchParams.get("state"),
      request.nextUrl.searchParams.get("code"),
      identity.owner,
    );
    const attempt = connectionReturn(
      "github",
      request.nextUrl.searchParams.get("state"),
      {
        actor: identity.owner,
        owner,
      },
    );
    return goTo(await githubSuccess(store, agentId, returnTo, attempt));
  } catch (error) {
    if (error instanceof ConnectionRestart)
      return NextResponse.redirect(
        githubReturnDestination(undefined, returnTo, "restart"),
      );
    const refusal = failure(error);
    // Signing in comes first. Anything else can be tried again in Lux.
    return refusal.status === 401
      ? refusal
      : goTo(githubReturnDestination(undefined, returnTo, "failed"));
  }
}

/** Ends the connection attempt and returns to a page of Lux. */
function goTo(destination: URL) {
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
}

export async function GET(request: NextRequest) {
  return withIntegrationWorkspace(request, () => execute(request));
}
