import { after } from "next/server";
import { parseSlackAction } from "../../../../../src/slack-interaction";
import { failure } from "../../../../../src/hosted-api";
import { startChatFix } from "../../../../../src/chat-fix-action";
import { safeRequest } from "../../../../../src/network";
import { prepareChatRun, startChatRun } from "../../../../../src/chat-run";
import { slackChatPreview } from "../../../../../src/chat-preview";
import { UserError } from "../../../../../src/domain";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

export async function POST(request: Request) {
  try {
    const action = await parseSlackAction(request);
    after(async () => {
      let result: Record<string, unknown>;
      try {
        if (action.action === "fix") {
          const link = await startChatFix(action.input);
          result = {
            response_type: "ephemeral",
            text: `Fix check started: <${link}|View run>`,
          };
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
          result = { text: "Canceled.", replace_original: true };
        } else {
          const preview = await prepareChatRun(
            { ...action.input, text: "find a bug in my app" },
            undefined,
            action.input.agentId,
          );
          const name =
            preview.kind === "preview" ? preview.agent.name : "the agent";
          const run = await startChatRun(
            action.input,
            undefined,
            action.input.agentId,
            action.input.revision,
          );
          result = {
            text: `Starting ${name}. I will post the result here. <${run.link}|View progress>`,
            replace_original: true,
          };
        }
      } catch (error) {
        result = {
          response_type: "ephemeral",
          text:
            error instanceof UserError
              ? error.message
              : "Lux could not complete this action. Ask Lux again.",
        };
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
      } catch {
        console.error("Slack action response failed");
      }
    });
    return Response.json({
      response_type: "ephemeral",
      text: action.action === "start" ? "Starting the agent…" : "",
    });
  } catch (error) {
    const response = failure(error);
    return Response.json(
      {
        response_type: "ephemeral",
        text: "Lux could not start the fix check. Open Lux to review this finding.",
      },
      { status: response.status },
    );
  }
}
