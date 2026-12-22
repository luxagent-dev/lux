import { log } from "../../../../../src/operational-logs.ts";
import { normalizeSlackCommand } from "../../../../../src/advanced-command";
import { after } from "next/server";
import * as z from "zod";
import { executeChatCommand } from "../../../../../src/chat-commands";
import { prepareChatRun } from "../../../../../src/chat-run";
import {
  slackChatChoices,
  slackChatHelp,
  slackChatPreview,
} from "../../../../../src/chat-preview";
import { verifySlackRequest } from "../../../../../src/slack-interaction";
import { database } from "../../../../../src/postgres";
import { unseal } from "../../../../../src/secrets";
import { safeRequest } from "../../../../../src/network";
import {
  failure,
  logFailure,
  refusal,
  requestDiagnostics,
} from "../../../../../src/hosted-api";
import { secretInput } from "../../../../../src/chat-secret-input";
import { UserError } from "../../../../../src/domain";
import { useAfterResponse } from "../../../../../src/after-response";

// Let shared code finish work after this route responds.
useAfterResponse(after);

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

const event = z.object({
  type: z.literal("app_mention"),
  user: z.string().min(1),
  channel: z.string().min(1),
  ts: z.string().min(1),
  text: z.string().max(32000),
  bot_id: z.string().optional(),
});
const envelope = z.discriminatedUnion("type", [
  z.object({ type: z.literal("url_verification"), challenge: z.string() }),
  z.object({
    type: z.literal("event_callback"),
    team_id: z.string(),
    event: z.object({ type: z.string() }).passthrough(),
  }),
]);

async function reply(
  team: string,
  channel: string,
  user: string,
  thread: string,
  message: { text: string; blocks?: unknown[] },
) {
  const rows = (
    await database().query(
      `SELECT id,owner,slack_token_box FROM lux_webhooks WHERE kind='slack' AND oauth_managed=true
     AND connected_user_id=$1 AND slack_team_id=$2 AND slack_channel_id=$3`,
      [user, team, channel],
    )
  ).rows as { id: string; owner: string; slack_token_box: string | null }[];
  if (rows.length !== 1 || !rows[0]!.slack_token_box) return;
  const row = rows[0]!;
  const token = unseal(
    row.slack_token_box!,
    `${row.owner}:webhook:${row.id}:slack-token`,
  );
  const result = await safeRequest("https://slack.com/api/chat.postMessage", {
    method: "POST",
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({
      channel,
      thread_ts: thread,
      ...message,
      parse: "none",
      unfurl_links: false,
      unfurl_media: false,
    }),
    allowLocal: false,
    signal: AbortSignal.timeout(10000),
    maxBytes: 20000,
  });
  if (result.status !== 200 || JSON.parse(result.bytes.toString()).ok !== true)
    throw new Error("Slack reply failed.");
}

async function execute(request: Request) {
  try {
    const body = await request.text();
    if (Buffer.byteLength(body) > 131072)
      return refusal("Request too large.", 413);
    verifySlackRequest(
      body,
      request.headers.get("x-slack-request-timestamp"),
      request.headers.get("x-slack-signature"),
    );
    const data = envelope.parse(JSON.parse(body));
    if (data.type === "url_verification")
      return Response.json({ challenge: data.challenge });
    if (data.event.type !== "app_mention") return Response.json({ ok: true });
    const mention = event.parse(data.event);
    if (mention.bot_id) return Response.json({ ok: true });
    const text = normalizeSlackCommand(
      mention.text.replace(/^\s*<@[^>]+>\s*/, "").trim(),
    );
    after(async () => {
      let message: { text: string; blocks?: unknown[] };
      try {
        if (secretInput(text))
          message = {
            text: "Remove credentials from this channel. Save them in Lux settings.",
          };
        else if (!text || /^help$/i.test(text))
          message = { text: slackChatHelp };
        else if (
          !/^(?:find\s+(?:a\s+)?bugs?|test|check)(?:\s|$)/i.test(text) &&
          !/^start\s/i.test(text)
        ) {
          const result = await executeChatCommand({
            kind: "slack",
            userId: mention.user,
            workspaceId: data.team_id,
            channelId: mention.channel,
            messageId: mention.ts,
            text,
          });
          message =
            result.card?.kind === "chat-preview"
              ? slackChatPreview(result.card.agent, mention.ts)
              : {
                  text: result.text
                    .replaceAll("&", "&amp;")
                    .replaceAll("<", "&lt;")
                    .replaceAll(">", "&gt;"),
                };
        } else {
          const preview = await prepareChatRun({
            kind: "slack",
            userId: mention.user,
            workspaceId: data.team_id,
            channelId: mention.channel,
            messageId: mention.ts,
            text,
          });
          message =
            preview.kind === "preview"
              ? slackChatPreview(preview.agent, mention.ts)
              : slackChatChoices(preview.agents, mention.ts, preview.more);
        }
      } catch (error) {
        logFailure("Slack mention failed.", error);
        message = {
          text:
            error instanceof UserError
              ? error.message
                  .slice(0, 500)
                  .replaceAll("&", "&amp;")
                  .replaceAll("<", "&lt;")
                  .replaceAll(">", "&gt;")
              : "Lux could not prepare this agent.",
        };
      }
      try {
        await reply(
          data.team_id,
          mention.channel,
          mention.user,
          mention.ts,
          message,
        );
      } catch (error) {
        log.error("Slack mention reply failed.", error);
      }
    });
    return Response.json({ ok: true });
  } catch (error) {
    return failure(error);
  }
}

export function POST(request: Request) {
  return requestDiagnostics(request, () => execute(request));
}
