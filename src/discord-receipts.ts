import { createHash } from "node:crypto";
export const discordReceiptId = (receipt: string) =>
  createHash("sha256").update(receipt).digest().readUInt32BE(0) & 0x7fffffff ||
  1;
export function hasDiscordReceipt(
  message: {
    content?: string;
    nonce?: string | number;
    components?: unknown[];
  },
  receipt: string,
) {
  const componentId = discordReceiptId(receipt);
  const contains = (value: unknown): boolean => {
    if (!value || typeof value !== "object") return false;
    const c = value as {
      type?: number;
      id?: number;
      custom_id?: string;
      components?: unknown[];
    };
    return (
      c.id === componentId ||
      (c.custom_id?.startsWith("lux:receipt:") &&
        c.custom_id.slice(12).split(":").includes(receipt)) ||
      c.custom_id === `lux:choose-agent:${receipt}` ||
      (c.custom_id?.startsWith("lux:settings:") &&
        c.custom_id.endsWith(`:${receipt}`)) ||
      (c.custom_id?.startsWith("lux:chat-cancel:") &&
        c.custom_id.endsWith(`:${receipt}`)) ||
      !!c.components?.some(contains)
    );
  };
  return (
    String(message.nonce) === receipt ||
    !!message.content?.endsWith(`\nReference: ${receipt}`) ||
    !!message.components?.some(contains)
  );
}
