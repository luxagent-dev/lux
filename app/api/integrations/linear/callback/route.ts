import { withIntegrationWorkspace } from "../../workspace-request";
import { withWorkspaceRequest } from "../../../../../src/workspace-request";
import { currentIdentity } from "../../../../identity";
import { NextRequest, NextResponse } from "next/server";
import { appOrigin } from "../../../../../src/agent-oauth";
import { ensure } from "../../../../../src/domain";
import { connectLinear, linearOAuthState } from "../../../../../src/linear";
import { PostgresStore } from "../../../../../src/postgres";
import { requireCurrentSchema } from "../../../../../src/schema";
import { failure } from "../../../../../src/hosted-api";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

async function execute(request: NextRequest) {
  try {
    const identity = await currentIdentity();
    ensure(identity, "Sign in to connect Linear.", 401);
    const params = request.nextUrl.searchParams;
    ensure(!params.has("error"), "Linear connection was not approved.");
    const code = params.get("code");
    const state = params.get("state");
    const cookie = request.cookies.get("lux_linear_oauth")?.value;
    ensure(code && state && cookie, "Linear connection expired. Try again.");
    const owner = await withWorkspaceRequest(
      request,
      identity.owner,
      undefined,
      async (context) => context.owner,
    );
    const { verifier, findingId } = linearOAuthState(cookie, owner, state);
    const store = new PostgresStore(owner);
    await requireCurrentSchema(store);
    await connectLinear(store, code, verifier);
    const destination = new URL(appOrigin());
    destination.searchParams.set("linear", "connected");
    if (findingId) destination.searchParams.set("findingId", findingId);
    destination.hash = findingId ? `finding/${findingId}` : "agents";
    const response = NextResponse.redirect(destination);
    response.cookies.set("lux_linear_oauth", "", {
      httpOnly: true,
      secure: new URL(appOrigin()).protocol === "https:",
      sameSite: "lax",
      path: "/api/integrations/linear",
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
