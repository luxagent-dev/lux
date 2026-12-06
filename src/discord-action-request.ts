import { createHmac, timingSafeEqual } from "node:crypto";
import * as z from "zod";
import { ensure } from "./domain.ts";

const action = z
  .object({
    kind: z.literal("discord"),
    webhookId: z.uuid(),
    findingId: z.uuid(),
    userId: z.string().regex(/^\d{15,22}$/),
    workspaceId: z.string().regex(/^\d{15,22}$/),
    channelId: z.string().regex(/^\d{15,22}$/),
    messageId: z.string().regex(/^\d{15,22}$/),
    sourceWebhookId: z.string().regex(/^\d{15,22}$/),
  })
  .strict();

export function signDiscordAction(
  body: string,
  timestamp: string,
  token: string,
) {
  return createHmac("sha256", token)
    .update(`${timestamp}.${body}`)
    .digest("hex");
}

export async function verifyDiscordRequest(request: Request, maxBytes = 2048) {
  const reader = request.body?.getReader();
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  if (reader)
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        bytes += value.byteLength;
        ensure(bytes <= maxBytes, "Discord request is too large.", 413);
        chunks.push(value);
      }
    } finally {
      await reader.cancel();
    }
  const body = Buffer.concat(chunks).toString();
  ensure(
    Buffer.byteLength(body) <= maxBytes,
    "Discord request is too large.",
    413,
  );
  const token = process.env.DISCORD_BOT_TOKEN;
  ensure(token, "Discord actions are not configured.", 503);
  const timestamp = request.headers.get("x-lux-timestamp");
  ensure(
    timestamp &&
      /^\d{13}$/.test(timestamp) &&
      Math.abs(Date.now() - Number(timestamp)) <= 300000,
    "Discord action expired.",
    401,
  );
  const expected = Buffer.from(signDiscordAction(body, timestamp, token));
  const actual = Buffer.from(request.headers.get("x-lux-signature") || "");
  ensure(
    actual.length === expected.length && timingSafeEqual(actual, expected),
    "Discord action is invalid.",
    401,
  );
  return JSON.parse(body) as unknown;
}

export async function parseDiscordAction(request: Request) {
  return action.parse(await verifyDiscordRequest(request));
}
