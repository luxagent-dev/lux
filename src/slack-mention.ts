import * as z from "zod";
import { normalizeSlackCommand } from "./advanced-command.ts";
import { executeChatCommand } from "./chat-commands.ts";
import {
  slackChatChoices,
  slackChatHelp,
  slackChatPreview,
} from "./chat-preview.ts";
import { prepareChatRun } from "./chat-run.ts";
import { secretInput } from "./chat-secret-input.ts";
import { privateCommand } from "./discord-commands.ts";
import { UserError } from "./domain.ts";
import { logFailure, refusal } from "./hosted-api.ts";
import { safeRequest } from "./network.ts";
import { log } from "./operational-logs.ts";
import { database } from "./postgres.ts";
import { unseal } from "./secrets.ts";
import { verifySlackRequest } from "./slack-interaction.ts";

const mentionEvent = z.object({
  type: z.literal("app_mention"),
  user: z.string().min(1),
  channel: z.string().min(1),
  ts: z.string().min(1),
  thread_ts: z.string().optional().catch(undefined),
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
type Mention = Omit<z.infer<typeof mentionEvent>, "type" | "text" | "bot_id">;
type Answer = {
  text: string;
  blocks?: unknown[];
  // Only the person who asked sees it.
  private?: boolean;
};

const startsRun =
  /^(?:run|launch|start|test|check|find\s+(?:a\s+)?bugs?)(?:\s|$)/i;

const escapeText = (text: string) =>
  text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");

async function answer(
  team: string,
  mention: Mention,
  text: string,
): Promise<Answer> {
  if (secretInput(text))
    return {
      text: "Remove credentials from this channel. Save them in Lux settings.",
      private: true,
    };
  if (!text || /^help$/i.test(text)) return { text: slackChatHelp };
  const input = {
    kind: "slack" as const,
    userId: mention.user,
    workspaceId: team,
    channelId: mention.channel,
    messageId: mention.ts,
    text,
  };
  if (
    /^(?:find\s+(?:a\s+)?bugs?|test|check)(?:\s|$)/i.test(text) ||
    /^start\s/i.test(text)
  ) {
    const preview = await prepareChatRun(input);
    return preview.kind === "preview"
      ? slackChatPreview(preview.agent, mention.ts)
      : slackChatChoices(preview.agents, mention.ts, preview.more);
  }
  const result = await executeChatCommand(input);
  return result.card?.kind === "chat-preview"
    ? slackChatPreview(result.card.agent, mention.ts)
    : { text: escapeText(result.text), private: privateCommand(text) };
}

export async function answerSlackMention(
  team: string,
  mention: Mention,
  text: string,
  send: typeof safeRequest = safeRequest,
) {
  let messages: Answer[];
  try {
    messages = [await answer(team, mention, text)];
  } catch (error) {
    logFailure("Slack mention failed.", error);
    messages = [
      // The thread gets a short answer. The reason stays private.
      ...(startsRun.test(text)
        ? [{ text: "Lux could not complete this action." }]
        : []),
      {
        text:
          error instanceof UserError
            ? escapeText(error.message.slice(0, 500))
            : "Lux could not prepare this agent.",
        private: true,
      },
    ];
  }
  const rows = (
    await database().query(
      `SELECT id,owner,slack_token_box FROM lux_webhooks WHERE kind='slack' AND oauth_managed=true
     AND connected_user_id=$1 AND slack_team_id=$2 AND slack_channel_id=$3`,
      [mention.user, team, mention.channel],
    )
  ).rows as { id: string; owner: string; slack_token_box: string | null }[];
  if (rows.length !== 1 || !rows[0]!.slack_token_box) return;
  const row = rows[0]!;
  const token = unseal(
    row.slack_token_box!,
    `${row.owner}:webhook:${row.id}:slack-token`,
  );
  // One message that Slack refuses must not hold back the other.
  const failures: unknown[] = [];
  for (const message of messages)
    await post(token, mention, message, send).catch((error) =>
      failures.push(error),
    );
  if (failures.length)
    throw new Error("Slack reply failed.", { cause: failures[0] });
}

async function post(
  token: string,
  mention: Mention,
  message: Answer,
  send: typeof safeRequest,
) {
  const { private: onlyAsker, ...content } = message;
  // Slack shows a private message in a thread only when the thread has replies.
  const thread = onlyAsker ? mention.thread_ts : mention.ts;
  const result = await send(
    `https://slack.com/api/chat.${onlyAsker ? "postEphemeral" : "postMessage"}`,
    {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        channel: mention.channel,
        ...(onlyAsker ? { user: mention.user } : {}),
        ...(thread ? { thread_ts: thread } : {}),
        ...content,
        parse: "none",
        unfurl_links: false,
        unfurl_media: false,
      }),
      allowLocal: false,
      signal: AbortSignal.timeout(10000),
      maxBytes: 20000,
    },
  );
  if (result.status !== 200 || JSON.parse(result.bytes.toString()).ok !== true)
    throw new Error("Slack reply failed.");
}

// Answers Slack within its time limit, then finishes the work after the response.
export async function answerSlackEvent(
  request: Request,
  later: (work: () => Promise<void>) => void,
  send: typeof safeRequest = safeRequest,
) {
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
  const mention = mentionEvent.parse(data.event);
  if (mention.bot_id) return Response.json({ ok: true });
  const text = normalizeSlackCommand(
    mention.text.replace(/^\s*<@[^>]+>\s*/, "").trim(),
  );
  later(async () => {
    try {
      await answerSlackMention(data.team_id, mention, text, send);
    } catch (error) {
      log.error("Slack mention reply failed.", error);
    }
  });
  return Response.json({ ok: true });
}
