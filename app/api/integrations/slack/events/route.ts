import { after } from "next/server";
import { z } from "zod";
import { startChatRun } from "../../../../../src/chat-run";
import { verifySlackRequest } from "../../../../../src/slack-interaction";
import { database } from "../../../../../src/postgres";
import { unseal } from "../../../../../src/secrets";
import { safeRequest } from "../../../../../src/network";
import { failure } from "../../../../../src/hosted-api";
import { secretInput } from "../../../../../src/chat-secret-input";
import { UserError } from "../../../../../src/domain";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

const event = z.object({
  type: z.literal("app_mention"),
  user: z.string().min(1),
  channel: z.string().min(1),
  ts: z.string().min(1),
  text: z.string().max(4000),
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
  text: string,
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
      text,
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

export async function POST(request: Request) {
  try {
    const body = await request.text();
    if (Buffer.byteLength(body) > 16000)
      return new Response("Request too large.", { status: 413 });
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
    const text = mention.text.replace(/^\s*<@[^>]+>\s*/, "").trim();
    after(async () => {
      let message: string;
      try {
        if (secretInput(text))
          message =
            "Remove credentials from this channel. Save them in Lux settings.";
        else {
          const run = await startChatRun({
            kind: "slack",
            userId: mention.user,
            workspaceId: data.team_id,
            channelId: mention.channel,
            messageId: mention.ts,
            text,
          });
          if (run.replayed) return;
          message = `Run accepted: <${run.link}|View run>. I will post the result here.`;
        }
      } catch (error) {
        message =
          error instanceof UserError
            ? error.message
                .slice(0, 500)
                .replaceAll("&", "&amp;")
                .replaceAll("<", "&lt;")
                .replaceAll(">", "&gt;")
            : "Lux could not start this run.";
      }
      try {
        await reply(
          data.team_id,
          mention.channel,
          mention.user,
          mention.ts,
          message,
        );
      } catch {
        console.error("Slack mention reply failed.");
      }
    });
    return Response.json({ ok: true });
  } catch (error) {
    return failure(error);
  }
}
