import { withIntegrationWorkspace } from "../../../workspace-request";
import { withWorkspaceRequest } from "../../../../../../src/workspace-request";
import { log } from "../../../../../../src/operational-logs.ts";
import { currentIdentity } from "../../../../../identity";
import { NextRequest, NextResponse } from "next/server";
import { logFailure } from "../../../../../../src/hosted-api";
import { appOrigin } from "../../../../../../src/agent-oauth";
import {
  chatKind,
  chatOAuthState,
  connectChat,
} from "../../../../../../src/chat-connection";
import { PostgresStore } from "../../../../../../src/postgres";
import { requireCurrentSchema } from "../../../../../../src/schema";
import { sendTestWebhook } from "../../../../../../src/outgoing-webhook";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

async function execute(
  request: NextRequest,
  { params }: { params: Promise<{ kind: string }> },
) {
  const kind = chatKind.safeParse((await params).kind);
  if (!kind.success)
    return NextResponse.redirect(`${appOrigin()}/?notification=failed#agents`);
  let result = "failed";
  let agentId: string | undefined;
  try {
    const identity = await currentIdentity();
    if (!identity) throw new Error("Account session ended.");
    const state = request.nextUrl.searchParams.get("state");
    const cookie = request.cookies.get(`lux_chat_${kind.data}_oauth`)?.value;
    if (!state || !cookie) throw new Error("Connection state is missing.");
    const owner = await withWorkspaceRequest(
      request,
      identity.owner,
      undefined,
      async (context) => context.owner,
    );
    const connection = chatOAuthState(
      cookie,
      owner,
      kind.data,
      state,
      identity.owner,
    );
    agentId = connection.agentId;
    if (request.nextUrl.searchParams.has("error")) result = "cancelled";
    else {
      const code = request.nextUrl.searchParams.get("code");
      if (!code) throw new Error("Authorization code is missing.");
      const store = new PostgresStore(owner);
      await requireCurrentSchema(store);
      await connectChat(store, kind.data, code, connection.choice);
      try {
        await sendTestWebhook(store, undefined, kind.data);
        result = "connected";
      } catch (error) {
        logFailure("Chat connection test message failed", error);
        result = "unverified";
      }
    }
  } catch (error) {
    log.error(
      "Chat connection failed",
      kind.data,
      error instanceof Error ? error.name : "Error",
      error,
    );
  }
  const destination = new URL(appOrigin());
  destination.searchParams.set("notification", result);
  destination.searchParams.set("destination", kind.data);
  destination.hash = agentId ? `agent/${agentId}` : "agents";
  const response = NextResponse.redirect(destination);
  response.cookies.set(`lux_chat_${kind.data}_oauth`, "", {
    httpOnly: true,
    secure: new URL(appOrigin()).protocol === "https:",
    sameSite: "lax",
    path: `/api/integrations/notifications/${kind.data}`,
    maxAge: 0,
  });
  return response;
}

export async function GET(
  request: NextRequest,
  options: { params: Promise<{ kind: string }> },
) {
  return withIntegrationWorkspace(request, () => execute(request, options));
}
