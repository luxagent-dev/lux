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
export function seal(value: string, context: string): string {
  const nonce = randomBytes(12),
    cipher = createCipheriv("aes-256-gcm", key(), nonce);
  cipher.setAAD(Buffer.from(context));
  const data = Buffer.concat([cipher.update(value, "utf8"), cipher.final()]);
  return Buffer.concat([nonce, cipher.getAuthTag(), data]).toString("base64");
}
export function unseal(value: string, context: string): string {
  const data = Buffer.from(value, "base64");
  const cipher = createDecipheriv("aes-256-gcm", key(), data.subarray(0, 12));
  cipher.setAAD(Buffer.from(context));
  cipher.setAuthTag(data.subarray(12, 28));
  return Buffer.concat([
    cipher.update(data.subarray(28)),
    cipher.final(),
  ]).toString("utf8");
}
export const digest = (value: string) =>
  createHash("sha256").update(value).digest("hex");
