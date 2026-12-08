import { createHash, createHmac, hkdfSync, timingSafeEqual } from "node:crypto";
import { ensure, UserError } from "./domain.ts";
import {
  personOwner,
  requirePersonId,
  type IdentityDirectory,
} from "./identity.ts";
import { database } from "./postgres.ts";
import { enforceRate } from "./request-rates.ts";

// Sign-in for a self-hosted server with one owner. The owner's password is the
// LUX_OWNER_PASSWORD setting. A browser session is a signed cookie that names
// the password it was made with, so changing the password ends every session
// and refuses runs that an ended session asked to start.

export const PASSWORD_PERSON_ID = "owner";
export const SESSION_COOKIE = "lux_session";
const SESSION_DAYS = 30;
const MINIMUM_PASSWORD_LENGTH = 12;
// Password guesses allowed per minute across the whole server.
const SIGN_IN_ATTEMPTS_PER_MINUTE = 10;

export function passwordOwner() {
  return personOwner(PASSWORD_PERSON_ID, "password");
}

const missingPassword = () =>
  (process.env.LUX_OWNER_PASSWORD || "").length < MINIMUM_PASSWORD_LENGTH;

function ownerPassword() {
  ensure(
    !missingPassword(),
    `Set LUX_OWNER_PASSWORD to at least ${MINIMUM_PASSWORD_LENGTH} characters to sign in.`,
    503,
  );
  return process.env.LUX_OWNER_PASSWORD!;
}

// Session signatures use their own key, derived from the encryption key, so
// operators manage one fewer secret.
function sessionKey() {
  const secret = process.env.LUX_ENCRYPTION_KEY;
  ensure(secret, "LUX_ENCRYPTION_KEY is required to sign in.", 503);
  return Buffer.from(
    hkdfSync("sha256", secret, "", "lux password sessions", 32),
  );
}

const mac = (value: string) =>
  createHmac("sha256", sessionKey()).update(value).digest("base64url");

// Identifies the current password without revealing it. Every session made
// with this password carries it as its session ID.
function passwordGeneration() {
  return mac(`password:${ownerPassword()}`).slice(0, 22);
}

const digest = (value: string) => createHash("sha256").update(value).digest();

export interface PasswordSession {
  value: string;
  maxAge: number;
}

// Checks a sign-in attempt and returns the cookie for a new session.
export async function signInWithPassword(
  password: string,
  now = Date.now(),
): Promise<PasswordSession> {
  await enforceRate(database, {
    key: "password-sign-in",
    bucket: "write",
    limit: SIGN_IN_ATTEMPTS_PER_MINUTE,
    storage: "refuse",
  });
  const expected = ownerPassword();
  if (!timingSafeEqual(digest(password), digest(expected)))
    throw new UserError("That password is incorrect.", 401);
  const expires = Math.floor(now / 1000) + SESSION_DAYS * 86400;
  const body = `${expires}.${passwordGeneration()}`;
  return { value: `${body}.${mac(body)}`, maxAge: SESSION_DAYS * 86400 };
}

// The session ID in a valid, unexpired cookie made with the current password.
export function readPasswordSession(
  value: string | undefined,
  now = Date.now(),
) {
  const [expires, generation, signature, extra] = (value || "").split(".");
  if (!expires || !generation || !signature || extra !== undefined) return;
  // Without its settings the server cannot have made a session.
  if (!process.env.LUX_ENCRYPTION_KEY || missingPassword()) return;
  const expected = Buffer.from(mac(`${expires}.${generation}`));
  const actual = Buffer.from(signature);
  if (actual.length !== expected.length || !timingSafeEqual(actual, expected))
    return;
  if (!(Number(expires) * 1000 > now)) return;
  if (generation !== passwordGeneration()) return;
  return generation;
}

// The address the owner gives in LUX_OWNER_EMAIL, treated as verified because
// only the server's operator can set it.
function ownerEmail() {
  const email = process.env.LUX_OWNER_EMAIL?.trim();
  return email && /^[^\s@]+@[^\s@]+$/.test(email) ? email : undefined;
}

export function passwordAccount() {
  const email = ownerEmail();
  return { label: email || "Owner", primaryEmail: email, verifiedEmail: email };
}

export const passwordDirectory: IdentityDirectory = {
  async requireActiveAccount(owner) {
    requirePersonId(owner);
    return passwordAccount();
  },
  async requireActiveSession(owner, sessionId) {
    requirePersonId(owner);
    ensure(
      sessionId === passwordGeneration(),
      "The session that requested this start has expired or been revoked.",
      403,
    );
  },
};
