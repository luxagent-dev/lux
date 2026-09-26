import { createHmac, timingSafeEqual } from "node:crypto";
import { z } from "zod";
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
        action_id: z.literal("lux_verify_fix"),
        value: z.string(),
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
  const [webhookId, findingId, ...rest] = payload.actions[0]!.value.split(":");
  ensure(!rest.length && webhookId && findingId, "Invalid Lux action.");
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
  return {
    responseUrl: responseUrl.toString(),
    input: {
      kind: "slack",
      webhookId,
      findingId,
      userId: payload.user.id,
      workspaceId: payload.team.id,
      channelId: payload.channel.id,
      messageId: payload.container.message_ts,
    } as const,
  };
}
