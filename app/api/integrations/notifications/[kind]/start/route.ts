import { withIntegrationWorkspace } from "../../../workspace-request";
import { withWorkspaceRequest } from "../../../../../../src/workspace-request";
import { currentIdentity } from "../../../../../identity";
import { NextRequest, NextResponse } from "next/server";
import { logFailure } from "../../../../../../src/hosted-api";
import { appOrigin } from "../../../../../../src/agent-oauth";
import {
  chatAuthorization,
  chatChoice,
  chatKind,
} from "../../../../../../src/chat-connection";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

async function execute(
  request: NextRequest,
  { params }: { params: Promise<{ kind: string }> },
) {
  try {
    const kind = chatKind.parse((await params).kind);
    const choice = chatChoice.parse(
      request.nextUrl.searchParams.get("choice") ?? "channel",
    );
    const agentId = request.nextUrl.searchParams.get("agentId") ?? undefined;
    const identity = await currentIdentity();
    if (!identity) return NextResponse.redirect(`${appOrigin()}/sign-in`);
    const workspace = await withWorkspaceRequest(
      request,
      identity.owner,
      undefined,
      async (context) => context.owner,
    );
    const { url, cookie } = chatAuthorization(
      workspace,
      kind,
      choice,
      agentId,
      identity.owner,
    );
    const response = NextResponse.redirect(url);
    response.cookies.set(`lux_chat_${kind}_oauth`, cookie, {
      httpOnly: true,
      secure: new URL(appOrigin()).protocol === "https:",
      sameSite: "lax",
      path: `/api/integrations/notifications/${kind}`,
      maxAge: 600,
    });
    return response;
  } catch (error) {
    logFailure("Chat connection could not start", error);
    return NextResponse.redirect(`${appOrigin()}/?notification=failed#agents`);
  }
}

export async function GET(
  request: NextRequest,
  options: { params: Promise<{ kind: string }> },
) {
  return withIntegrationWorkspace(request, () => execute(request, options));
}
