import { createHmac, timingSafeEqual } from "node:crypto";
import * as z from "zod";
import { ensure } from "./domain.ts";

const action = z.object({
  type: z.literal("block_actions"),
  user: z.object({ id: z.string() }),
  team: z.object({ id: z.string() }),
  channel: z.object({ id: z.string() }),
  container: z.object({ message_ts: z.string() }),
  response_url: z.string().url(),
  actions: z
    .array(
      z.object({
        action_id: z.enum([
          "lux_verify_fix",
          "lux_chat_start",
          "lux_chat_select",
          "lux_chat_cancel",
        ]),
        value: z.string().optional(),
        selected_option: z.object({ value: z.string() }).optional(),
      }),
    )
    .length(1),
});

export function verifySlackRequest(
  body: string,
  timestamp: string | null,
  signature: string | null,
) {
  const secret = process.env.SLACK_SIGNING_SECRET;
  ensure(secret, "Slack interactions are not configured.", 503);
  ensure(
    timestamp &&
      /^\d{10}$/.test(timestamp) &&
      Math.abs(Date.now() / 1000 - Number(timestamp)) <= 300,
    "Slack request expired.",
    401,
  );
  const expected = Buffer.from(
    `v0=${createHmac("sha256", secret)
      .update(`v0:${timestamp}:${body}`)
      .digest("hex")}`,
  );
  const actual = Buffer.from(signature || "");
  ensure(
    actual.length === expected.length && timingSafeEqual(actual, expected),
    "Slack request is invalid.",
    401,
  );
}

export async function parseSlackAction(request: Request) {
  const body = await request.text();
  ensure(Buffer.byteLength(body) <= 16000, "Slack request is too large.", 413);
  verifySlackRequest(
    body,
    request.headers.get("x-slack-request-timestamp"),
    request.headers.get("x-slack-signature"),
  );
  const payload = action.parse(
    JSON.parse(new URLSearchParams(body).get("payload") || "null"),
  );
  const responseUrl = new URL(payload.response_url);
  ensure(
    responseUrl.protocol === "https:" &&
      ["hooks.slack.com", "hooks.slack-gov.com"].includes(
        responseUrl.hostname,
      ) &&
      responseUrl.pathname.startsWith("/actions/"),
    "Invalid Slack response URL.",
    400,
  );
  const common = {
    responseUrl: responseUrl.toString(),
    userId: payload.user.id,
    workspaceId: payload.team.id,
    channelId: payload.channel.id,
  };
  const selected = payload.actions[0]!;
  if (selected.action_id === "lux_verify_fix") {
    const [webhookId, findingId, ...rest] = (selected.value || "").split(":");
    ensure(!rest.length && webhookId && findingId, "Invalid Lux action.");
    return {
      action: "fix" as const,
      responseUrl: common.responseUrl,
      input: {
        kind: "slack" as const,
        webhookId,
        findingId,
        userId: common.userId,
        workspaceId: common.workspaceId,
        channelId: common.channelId,
        messageId: payload.container.message_ts,
      },
    };
  }
  const value =
    selected.action_id === "lux_chat_select"
      ? selected.selected_option?.value
      : selected.value;
  const [messageId, agentId, revision, ...rest] = (value || "").split(":");
  ensure(
    !rest.length && /^\d{10}\.\d{6}$/.test(messageId || ""),
    "Invalid Lux action.",
  );
  if (selected.action_id !== "lux_chat_cancel") z.uuid().parse(agentId);
  if (selected.action_id === "lux_chat_start")
    ensure(/^[a-f0-9]{12}$/.test(revision || ""), "Invalid Lux action.");
  return {
    action:
      selected.action_id === "lux_chat_start"
        ? ("start" as const)
        : selected.action_id === "lux_chat_select"
          ? ("select" as const)
          : ("cancel" as const),
    responseUrl: common.responseUrl,
    input: {
      kind: "slack" as const,
      userId: common.userId,
      workspaceId: common.workspaceId,
      channelId: common.channelId,
      messageId: messageId!,
      ...(agentId ? { agentId } : {}),
      ...(revision ? { revision } : {}),
    },
  };
}
