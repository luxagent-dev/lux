import { log } from "../../../../../src/operational-logs.ts";
import { after } from "next/server";
import { parseSlackAction } from "../../../../../src/slack-interaction";
import {
  failure,
  logFailure,
  requestDiagnostics,
} from "../../../../../src/hosted-api";
import { startChatFix } from "../../../../../src/chat-fix-action";
import { safeRequest } from "../../../../../src/network";
import { prepareChatRun, startChatRun } from "../../../../../src/chat-run";
import {
  slackActionReply,
  slackChatPreview,
} from "../../../../../src/chat-preview";
import { UserError } from "../../../../../src/domain";
import { useAfterResponse } from "../../../../../src/after-response";

// Let shared code finish work after this route responds.
useAfterResponse(after);

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

async function execute(request: Request) {
  try {
    const action = await parseSlackAction(request);
    after(async () => {
      let result: Record<string, unknown>;
      try {
        if (action.action === "fix") {
          const link = await startChatFix(action.input);
          result = slackActionReply({ kind: "fix-started", link });
        } else if (action.action === "select") {
          const preview = await prepareChatRun(
            action.input,
            undefined,
            action.input.agentId,
          );
          if (preview.kind !== "preview")
            throw new Error("Agent is unavailable.");
          result = {
            ...slackChatPreview(preview.agent, action.input.messageId),
            replace_original: true,
          };
        } else if (action.action === "cancel") {
          await prepareChatRun({
            ...action.input,
            text: "find a bug in my app",
          });
          result = slackActionReply({ kind: "canceled" });
        } else {
          const run = await startChatRun(
            action.input,
            undefined,
            action.input.agentId,
            action.input.revision,
          );
          result = slackActionReply(
            "waiting" in run
              ? { kind: "waiting", link: run.link, waiting: run.waiting }
              : { kind: "started", link: run.link, replayed: run.replayed },
          );
        }
      } catch (error) {
        logFailure("Slack action failed.", error);
        result = slackActionReply({
          kind: "failed",
          ...(error instanceof UserError ? { message: error.message } : {}),
        });
      }
      try {
        await safeRequest(action.responseUrl, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(result),
          allowLocal: false,
          signal: AbortSignal.timeout(10000),
          maxBytes: 0,
        });
      } catch (error) {
        log.error("Slack action response failed", error);
      }
    });
    return new Response(null, { status: 200 });
  } catch (error) {
    const response = failure(error);
    return Response.json(slackActionReply({ kind: "fix-unavailable" }), {
      status: response.status,
    });
  }
}

export function POST(request: Request) {
  return requestDiagnostics(request, () => execute(request));
}
