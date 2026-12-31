import { withIntegrationWorkspace } from "../../workspace-request";
import { withWorkspaceRequest } from "../../../../../src/workspace-request";
import { currentIdentity } from "../../../../identity";
import { NextRequest, NextResponse } from "next/server";
import { linearAuthorization } from "../../../../../src/linear";
import { failure } from "../../../../../src/hosted-api";
import { appOrigin } from "../../../../../src/agent-oauth";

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
    const { url, cookie } = linearAuthorization(
      workspace,
      request.nextUrl.searchParams.get("findingId") || undefined,
      identity.owner,
    );
    const response = NextResponse.redirect(url);
    response.cookies.set("lux_linear_oauth", cookie, {
      httpOnly: true,
      secure: new URL(appOrigin()).protocol === "https:",
      sameSite: "lax",
      path: "/api/integrations/linear",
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
