import { createHash } from "node:crypto";
import { ensure, UserError } from "./domain.ts";
import { safeRequest } from "./network.ts";
import { hasDiscordReceipt, discordReceiptId } from "./discord-receipts.ts";

export type DiscordMessage = {
  id: string;
  content: string;
  nonce?: string;
  components?: unknown[];
  author: { id: string };
};
export type DiscordAttachment = {
  name: string;
  data: Buffer;
  mediaType: string;
};
export const discordNonce = (id: string, stage: string) =>
  createHash("sha256").update(`${id}:${stage}`).digest("hex").slice(0, 25);
export async function discordRequest(
  path: string,
  method = "GET",
  body?: unknown,
  send: typeof safeRequest = safeRequest,
  files: DiscordAttachment[] = [],
): Promise<Record<string, unknown>> {
  ensure(process.env.DISCORD_BOT_TOKEN, "Discord bot is not configured.", 503);
  let bytes = body ? Buffer.from(JSON.stringify(body)) : undefined;
  let contentType = "application/json";
  if (files.length) {
    const form = new FormData();
    form.append("payload_json", JSON.stringify(body));
    for (const [index, file] of files.entries())
      form.append(
        `files[${index}]`,
        new Blob([Uint8Array.from(file.data)], { type: file.mediaType }),
        file.name,
      );
    const encoded = new Response(form);
    contentType = encoded.headers.get("content-type")!;
    bytes = Buffer.from(await encoded.arrayBuffer());
  }
  const response = await send("https://discord.com/api/v10" + path, {
    method,
    headers: {
      authorization: "Bot " + process.env.DISCORD_BOT_TOKEN,
      ...(bytes ? { "content-type": contentType } : {}),
    },
    ...(bytes ? { body: bytes } : {}),
    allowLocal: false,
    signal: AbortSignal.timeout(5000),
    maxBytes: 2_000_000,
  });
  if (response.status < 200 || response.status >= 300)
    throw new UserError(
      `Discord returned HTTP ${response.status}. Check the bot's channel and thread permissions.`,
      response.status === 429 || response.status >= 500 ? 503 : response.status,
    );
  return response.bytes.length ? JSON.parse(response.bytes.toString()) : {};
}
export async function findDiscordMessage(
  channel: string,
  receipt: string,
  since: Date,
  send: typeof safeRequest,
  legacy?: (message: DiscordMessage) => boolean,
): Promise<DiscordMessage | undefined> {
  const appId = process.env.DISCORD_APPLICATION_ID;
  ensure(appId, "Discord application is not configured.", 503);
  const after = String(
    (BigInt(Math.max(1420070400000, since.getTime() - 5000)) -
      1420070400000n) <<
      22n,
  );
  let before: string | undefined;
  for (let page = 0; page < 10; page++) {
    const query = new URLSearchParams({
      limit: "100",
      ...(before ? { before } : { after }),
    });
    const messages = (await discordRequest(
      `/channels/${channel}/messages?${query}`,
      "GET",
      undefined,
      send,
      // SAFETY: discordRequest returns generic Record; Discord messages endpoint returns an array
    )) as unknown as DiscordMessage[];
    const match = messages.find(
      (m) =>
        m.author.id === appId && (hasDiscordReceipt(m, receipt) || legacy?.(m)),
    );
    if (match) return match;
    if (messages.length < 100) return;
    before = messages.at(-1)!.id;
    if (BigInt(before) <= BigInt(after)) return;
  }
  throw new UserError(
    "Discord message history is too busy to recover a message.",
    503,
  );
}
export async function sendDiscordOnce(
  channel: string,
  receipt: string,
  since: Date,
  payload: object,
  send: typeof safeRequest,
  legacy?: (m: DiscordMessage) => boolean,
  files: DiscordAttachment[] = [],
): Promise<string> {
  const previous = await findDiscordMessage(
    channel,
    receipt,
    since,
    send,
    legacy,
  );
  if (previous) return previous.id;
  const message = await discordRequest(
    `/channels/${channel}/messages`,
    "POST",
    {
      ...payload,
      ...("components" in payload && Array.isArray(payload.components)
        ? {
            components: payload.components.map((component, index) =>
              index === 0
                ? { ...component, id: discordReceiptId(receipt) }
                : component,
            ),
          }
        : {}),
      nonce: receipt,
      enforce_nonce: true,
    },
    send,
    files,
  );
  ensure(
    typeof message.id === "string",
    "Discord did not return a message ID.",
    502,
  );
  return message.id as string;
}
