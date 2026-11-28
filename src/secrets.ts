import {
  createCipheriv,
  createDecipheriv,
  randomBytes,
  createHash,
} from "node:crypto";
import { ensure } from "./domain.ts";

function key() {
  const value = Buffer.from(process.env.LUX_ENCRYPTION_KEY || "", "base64");
  ensure(value.length === 32, "Set a 32-byte base64 LUX_ENCRYPTION_KEY.", 503);
  return value;
}
export function seal(
  value: string,
  context: string,
  encryptionKey: Buffer = key(),
): string {
  const nonce = randomBytes(12),
    cipher = createCipheriv("aes-256-gcm", encryptionKey, nonce);
  cipher.setAAD(Buffer.from(context));
  const data = Buffer.concat([cipher.update(value, "utf8"), cipher.final()]);
  return Buffer.concat([nonce, cipher.getAuthTag(), data]).toString("base64");
}
export function encryptionKeys(): Buffer[] {
  let previous: unknown;
  try {
    previous = JSON.parse(process.env.LUX_ENCRYPTION_PREVIOUS_KEYS || "[]");
  } catch {
    throw new Error("Invalid previous encryption key configuration.");
  }
  ensure(
    Array.isArray(previous) &&
      previous.length <= 4 &&
      previous.every(
        (value) =>
          typeof value === "string" &&
          Buffer.from(value, "base64").length === 32,
      ),
    "Previous encryption keys must be up to four base64 32-byte keys.",
    503,
  );
  return [
    key(),
    ...previous.map((value) => Buffer.from(value as string, "base64")),
  ];
}
export function unseal(
  value: string,
  context: string,
  encryptionKey?: Buffer,
): string {
  const data = Buffer.from(value, "base64");
  for (const candidate of encryptionKey ? [encryptionKey] : encryptionKeys()) {
    try {
      const cipher = createDecipheriv(
        "aes-256-gcm",
        candidate,
        data.subarray(0, 12),
      );
      cipher.setAAD(Buffer.from(context));
      cipher.setAuthTag(data.subarray(12, 28));
      return Buffer.concat([
        cipher.update(data.subarray(28)),
        cipher.final(),
      ]).toString("utf8");
    } catch {
      /* Only authenticated plaintext is returned. Try the bounded old-key ring. */
    }
  }
  throw new Error("Credential decryption failed.");
}
export const digest = (value: string) =>
  createHash("sha256").update(value).digest("hex");
