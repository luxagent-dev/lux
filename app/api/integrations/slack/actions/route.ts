import { after } from "next/server";
import { parseSlackAction } from "../../../../../src/slack-interaction";
import { failure } from "../../../../../src/hosted-api";
import { startChatFix } from "../../../../../src/chat-fix-action";
import { safeRequest } from "../../../../../src/network";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

export async function POST(request: Request) {
  try {
    const { input, responseUrl } = await parseSlackAction(request);
    after(async () => {
      let text: string;
      try {
        const link = await startChatFix(input);
        text = `Fix check started: <${link}|View run>`;
      } catch (error) {
        text =
          error instanceof Error && error.message.includes("Only the person")
            ? error.message
            : "Lux could not start the fix check. Open Lux to review this finding.";
      }
      try {
        await safeRequest(responseUrl, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ response_type: "ephemeral", text }),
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
      text: "Starting one fix check. Lux will post the result here.",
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
