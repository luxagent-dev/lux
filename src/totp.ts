import { createHmac } from "node:crypto";

const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

// Accept a secret as authenticator apps show it: spaced, lower case, padded,
// or inside an otpauth:// link. Returns undefined when it is not base32.
export function normalizeTotpSecret(input: string) {
  let value = input.trim();
  if (/^otpauth:\/\//i.test(value)) {
    try {
      value = new URL(value).searchParams.get("secret") ?? "";
    } catch {
      return undefined;
    }
  }
  value = value.replace(/[\s-]/g, "").replace(/=+$/, "").toUpperCase();
  return /^[A-Z2-7]{16,128}$/.test(value) ? value : undefined;
}

// RFC 6238 code: SHA-1, 30-second steps, six digits, as authenticator apps use.
export function totp(secret: string, now = Date.now()) {
  let bits = "";
  for (const char of secret)
    bits += alphabet.indexOf(char).toString(2).padStart(5, "0");
  const key = Buffer.alloc(Math.floor(bits.length / 8));
  for (let i = 0; i < key.length; i++)
    key[i] = parseInt(bits.slice(i * 8, i * 8 + 8), 2);
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(Math.floor(now / 30000)));
  const hmac = createHmac("sha1", key).update(counter).digest();
  const offset = hmac[hmac.length - 1]! & 15;
  return String((hmac.readUInt32BE(offset) & 0x7fffffff) % 1_000_000).padStart(
    6,
    "0",
  );
}
