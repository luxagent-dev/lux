import {
  createHash,
  createHmac,
  hkdfSync,
  randomBytes,
  randomUUID,
  scrypt,
  timingSafeEqual,
} from "node:crypto";
import { promisify } from "node:util";
import * as z from "zod";
import { isPersonRemoved } from "./account-status.ts";
import { FormFieldError } from "./user-error.ts";
import { ensure, UserError } from "./domain.ts";
import { emailAvailable, sendEmail } from "./email.ts";
import {
  FINDING_INVITER_ACTIVE,
  INVITATION_ENDED,
  WORKSPACE_INVITER_ACTIVE,
} from "./invitation-access.ts";
import {
  identityKind,
  memberId,
  personId,
  personOwner,
  requirePersonId,
  type Account,
  type IdentityDirectory,
} from "./identity.ts";
import { log } from "./operational-logs.ts";
import { database, PostgresStore } from "./postgres.ts";
import {
  DAY_MS,
  enforceRate,
  RateLimitError,
  returnRate,
  type RateRule,
} from "./request-rates.ts";
import { digest as tokenDigest } from "./secrets.ts";
import { SsoError, ssoSettings, type SsoIdentity } from "./local-sso.ts";

// Accounts kept by a self-hosted server.
//
// The owner is defined by the server settings LUX_OWNER_EMAIL and
// LUX_OWNER_PASSWORD. Everyone else joins through a workspace invitation and
// has a row in lux_local_people. People sign in with a password, with the
// server's single sign-on (local-sso.ts), or both. A browser session is a signed cookie naming
// the person and their sign-in revision. Changing the owner's password, or a
// person's password, reset or removal, changes the revision: that ends every
// session the person had and refuses runs those sessions asked to start.

export const OWNER_ID = "owner";
export const SESSION_COOKIE = "lux_session";
export const MINIMUM_PASSWORD_LENGTH = 12;
const SESSION_DAYS = 30;
const RESET_HOURS = 24;
const ACTIVATION_MINUTES = 15;
// Passwords checked per minute: for one address, and for all sign-ins together.
const PASSWORD_ATTEMPTS = { address: 10, server: 60 };
// Addresses without an account share these. The number of counters is fixed.
const ADDRESS_COUNTERS = 16384;
// Every other limit on getting into an account, per minute unless it says day.
// `each` is one link, account or address. `source` is one inviter or company.
// `server` is everyone together. `unusable` is for attempts that can't succeed.
// The server owner's own invitations have only the limit for `each`.
const ACCOUNT_LIMITS = {
  "invited-account": { each: 10, source: 20, server: 60, unusable: 30 },
  "password-reset": { each: 10, source: 0, server: 30, unusable: 30 },
  "sso-sign-in": { each: 10, source: 0, server: 30, unusable: 30 },
  code: {
    each: 2,
    eachDay: 10,
    source: 20,
    sourceDay: 500,
    server: 60,
    serverDay: 2000,
    unusable: 30,
  },
} as const;

export const localOwner = (id: string) => personOwner(id, "local");
export const isServerOwner = (owner: string) =>
  personId(owner, "local") === OWNER_ID;

export const emailInput = z
  .string()
  .trim()
  .toLowerCase()
  .pipe(z.email("Enter an email address.").max(320));

export const newPasswordInput = z
  .string()
  .min(
    MINIMUM_PASSWORD_LENGTH,
    `Use at least ${MINIMUM_PASSWORD_LENGTH} characters.`,
  )
  .max(200, "Use at most 200 characters.");

const linkToken = /^[A-Za-z0-9_-]{20,100}$/;

function chosenPassword(password: string) {
  const result = newPasswordInput.safeParse(password);
  if (!result.success)
    throw new FormFieldError(
      "password",
      result.error.issues[0]?.message || "Choose a password.",
    );
  return result.data;
}

// --- The owner, from settings -------------------------------------------------

function ownerSettings() {
  const email = emailInput.safeParse(process.env.LUX_OWNER_EMAIL || "");
  const password = process.env.LUX_OWNER_PASSWORD || "";
  ensure(
    email.success && password.length >= MINIMUM_PASSWORD_LENGTH,
    `Set LUX_OWNER_EMAIL, and LUX_OWNER_PASSWORD to at least ${MINIMUM_PASSWORD_LENGTH} characters, to sign in.`,
    503,
  );
  return { email: email.data, password };
}

function settingsReady() {
  try {
    ownerSettings();
    sessionKey();
    return true;
  } catch {
    return false;
  }
}

// --- Signing ------------------------------------------------------------------

// Session signatures use their own key, derived from the encryption key, so
// operators manage one fewer secret.
function sessionKey() {
  const secret = process.env.LUX_ENCRYPTION_KEY;
  ensure(secret, "LUX_ENCRYPTION_KEY is required to sign in.", 503);
  return Buffer.from(hkdfSync("sha256", secret, "", "lux local sessions", 32));
}

const mac = (value: string) =>
  createHmac("sha256", sessionKey()).update(value).digest("base64url");

const sha256 = (value: string) => createHash("sha256").update(value).digest();

// --- Password hashes ----------------------------------------------------------

const scryptAsync = promisify(scrypt) as (
  password: string,
  salt: Buffer,
  length: number,
  options: { N: number; r: number; p: number; maxmem: number },
) => Promise<Buffer>;
const SCRYPT = { N: 2 ** 15, r: 8, p: 1, maxmem: 64 * 1024 * 1024 };

async function hashPassword(password: string) {
  const salt = randomBytes(16);
  const hash = await scryptAsync(password, salt, 32, SCRYPT);
  return `scrypt$${SCRYPT.N}$${SCRYPT.r}$${SCRYPT.p}$${salt.toString("base64url")}$${hash.toString("base64url")}`;
}

// Compared against when the email is unknown, so a wrong email takes as long
// to refuse as a wrong password.
let decoy: Promise<string> | undefined;

async function passwordMatches(password: string, stored: string | null) {
  const [scheme, n, r, p, salt, hash] = (
    stored || (await (decoy ||= hashPassword(randomUUID())))
  ).split("$");
  if (scheme !== "scrypt" || !salt || !hash) return false;
  const expected = Buffer.from(hash, "base64url");
  const actual = await scryptAsync(
    password,
    Buffer.from(salt, "base64url"),
    expected.length,
    { N: Number(n), r: Number(r), p: Number(p), maxmem: SCRYPT.maxmem },
  );
  return timingSafeEqual(actual, expected) && stored !== null;
}

// --- People -------------------------------------------------------------------

interface LocalPerson {
  id: string;
  email: string;
  // Changes whenever this person's sign-in changes.
  revision: string;
  passwordHash: string | null;
  // The single sign-on account linked to this person, if any.
  sso?: { issuer: string; subject: string };
}

function ownerPerson(): LocalPerson {
  const { email, password } = ownerSettings();
  return {
    id: OWNER_ID,
    email,
    revision: mac(`owner-password:${password}`).slice(0, 22),
    passwordHash: null,
  };
}

const personRow = (row: Record<string, unknown>): LocalPerson => ({
  id: row.id as string,
  email: row.email as string,
  revision: row.sign_in_revision as string,
  passwordHash: row.password_hash as string | null,
  ...(row.sso_subject
    ? {
        sso: {
          issuer: row.sso_issuer as string,
          subject: row.sso_subject as string,
        },
      }
    : {}),
});

async function findPerson(id: string) {
  if (id === OWNER_ID) return ownerPerson();
  if (!z.uuid().safeParse(id).success) return undefined;
  const row = (
    await database().query(
      "SELECT * FROM lux_local_people WHERE id=$1 AND removed_at IS NULL",
      [id],
    )
  ).rows[0];
  return row ? personRow(row) : undefined;
}

async function findPersonByEmail(email: string) {
  // Every address does the same work.
  const row = (
    await database().query(
      "SELECT * FROM lux_local_people WHERE email=$1 AND removed_at IS NULL",
      [email],
    )
  ).rows[0];
  if (email === ownerSettings().email) return ownerPerson();
  return row ? personRow(row) : undefined;
}

// The owner's address comes from the operator. Everyone else's was confirmed by
// an emailed code, the owner's own invitation or the identity provider. People
// who joined before that keep their access; email_verified marks them.
const account = (person: LocalPerson): Account => ({
  label: person.email,
  primaryEmail: person.email,
  verifiedEmail: person.email,
});

// --- Sessions -----------------------------------------------------------------

export interface LocalSession {
  value: string;
  maxAge: number;
}

function startSession(
  person: Pick<LocalPerson, "id" | "revision">,
  now = Date.now(),
): LocalSession {
  const expires = Math.floor(now / 1000) + SESSION_DAYS * 86400;
  const body = `${expires}.${person.id}.${person.revision}`;
  return { value: `${body}.${mac(body)}`, maxAge: SESSION_DAYS * 86400 };
}

const sessionId = (person: LocalPerson, expires: string) =>
  `${person.id}.${person.revision}.${expires}`;

// The person behind a valid, unexpired cookie whose revision is current.
export async function readSession(value: string | undefined, now = Date.now()) {
  const parts = (value || "").split(".");
  if (parts.length !== 4 || !settingsReady()) return;
  const [expires, id, revision, signature] = parts as [
    string,
    string,
    string,
    string,
  ];
  const expected = Buffer.from(mac(`${expires}.${id}.${revision}`));
  const actual = Buffer.from(signature);
  if (actual.length !== expected.length || !timingSafeEqual(actual, expected))
    return;
  if (!(Number(expires) * 1000 > now)) return;
  const person = await findPerson(id);
  if (!person || person.revision !== revision) return;
  return { personId: person.id, sessionId: sessionId(person, expires) };
}

// Counts one password for this address, whether or not it has an account.
async function limitAddress(address: string, person?: LocalPerson) {
  // Spreads addresses over the counters.
  const counter =
    person?.id ??
    Buffer.from(
      mac(`password attempts ${address}`),
      "base64url",
    ).readUInt32BE() % ADDRESS_COUNTERS;
  await limitPasswords(
    `password-sign-in:${counter}`,
    PASSWORD_ATTEMPTS.address,
  );
}

const limitPasswords = (key: string, attempts: number) =>
  enforceRate(database, {
    key,
    bucket: "write",
    limit: attempts,
    storage: "refuse",
  });

// The limits for invitations, reset links and single sign-on. Unusable links
// have a separate one.
// `holder` is the link or account used, and `sources` are who shares a limit for
// it. `alone` counts only the holder.
async function limitAttempts(
  kind: Exclude<keyof typeof ACCOUNT_LIMITS, "code">,
  usable: boolean,
  holder: string,
  { sources = [], alone = false }: { sources?: string[]; alone?: boolean } = {},
) {
  const limit = (key: string, attempts: number) =>
    enforceRate(database, {
      key,
      bucket: "write",
      limit: attempts,
      storage: "refuse",
    });
  const limits = ACCOUNT_LIMITS[kind];
  if (!usable) return limit(`${kind}-invalid`, limits.unusable);
  await limit(`${kind}:${tokenDigest(holder)}`, limits.each);
  if (alone) return;
  for (const source of sources) await limit(`${kind}:${source}`, limits.source);
  await limit(kind, limits.server);
}

// With LUX_REQUIRE_SSO, only the server owner may use a password: the
// owner's is the way back in when the identity provider is down.
function passwordsOff() {
  const settings = ssoSettings();
  return settings?.required ? settings : undefined;
}

function requirePasswords(refusal: string) {
  const settings = passwordsOff();
  ensure(
    !settings,
    `${refusal} This server signs people in with ${settings?.name}.`,
    409,
  );
}

export async function signIn(email: string, password: string) {
  const address = emailInput.safeParse(email);
  const person = address.success
    ? await findPersonByEmail(address.data)
    : undefined;
  await limitAddress(address.data ?? "", person);
  const ownerMatches =
    timingSafeEqual(sha256(password), sha256(ownerSettings().password)) &&
    person?.id === OWNER_ID;
  try {
    await limitPasswords("password-sign-in", PASSWORD_ATTEMPTS.server);
  } catch (error) {
    // The owner's password was checked above.
    if (ownerMatches && error instanceof RateLimitError)
      return startSession(person);
    throw error;
  }
  const sso = passwordsOff();
  if (sso && address.data !== ownerSettings().email)
    throw new UserError(`Continue with ${sso.name} to sign in.`, 401);
  // Every sign-in does the same work.
  const saved = await passwordMatches(password, person?.passwordHash ?? null);
  const matches = person?.id === OWNER_ID ? ownerMatches : saved;
  if (!person || !matches)
    throw new UserError("That email and password don't match.", 401);
  return startSession(person);
}

// --- Joining through an invitation ---------------------------------------------

// The two kinds of invitation link, by their query parameter. Each names the
// invited address. The link alone doesn't confirm the address.
export const INVITATION_LINKS = {
  workspaceInvite: `SELECT i.email,i.owner,i.created_by,w.name FROM lux_workspace_invitations i JOIN lux_workspaces w USING(owner)
     WHERE i.token_hash=$1 AND i.revoked_at IS NULL AND i.accepted_at IS NULL
       AND i.expires_at>statement_timestamp() AND w.deleted_at IS NULL AND ${WORKSPACE_INVITER_ACTIVE}`,
  findingInvite: `SELECT i.email,i.owner,i.created_by,'a shared findings queue' AS name FROM lux_finding_team_invites i
     WHERE i.token_hash=$1 AND i.cancelled_at IS NULL AND i.accepted_at IS NULL AND i.expires_at>statement_timestamp()
       AND ${FINDING_INVITER_ACTIVE}`,
} as const;
export type InvitationLink = keyof typeof INVITATION_LINKS;

// The invitation an app path carries, such as /?workspaceInvite=…
export function invitationInPath(path: string) {
  const params = new URL(path, "https://lux.invalid").searchParams;
  for (const link of Object.keys(INVITATION_LINKS) as InvitationLink[]) {
    const token = params.get(link);
    if (token) return { link, token };
  }
}

// How an invited person shows that the address is theirs. Without email, the
// server owner's own invitation is enough: the owner already controls every
// account on the server. Findings queue invitations store the inviter's bare ID.
const invitedByOwner = (invitedBy: string) =>
  invitedBy === OWNER_ID || isServerOwner(invitedBy);

const addressProof = (invitedBy: string) =>
  emailAvailable() ? "code" : invitedByOwner(invitedBy) ? "owner" : undefined;

// Whether this person's invitations only work for people who have an account.
export const inviteesNeedAccount = (inviter: string) =>
  !ssoSettings() && !addressProof(inviter);

export const ownerMustInvite =
  "Only the server owner can invite people who don't have an account yet. Ask them for an invitation.";

// A service account acts for the person who made it, directly or through
// another service account.
async function personBehind(actor: string) {
  const { rows } = await database().query(
    `WITH RECURSIVE makers(actor,depth) AS (
       SELECT $1::text,0
       UNION ALL
       SELECT s.created_by,m.depth+1 FROM makers m
       JOIN lux_workspace_service_accounts s
         ON s.id=CASE WHEN m.actor ~ '^service:[0-9a-f-]{36}$' THEN substr(m.actor,9)::uuid END
       WHERE m.depth<100
     ) SELECT actor FROM makers ORDER BY depth DESC LIMIT 1`,
    [actor],
  );
  return rows[0]!.actor as string;
}

// The invitation behind a link, while someone can still use it to join.
export async function pendingInvitation(link: InvitationLink, token: string) {
  if (!linkToken.test(token)) return;
  const row = (
    await database().query(INVITATION_LINKS[link], [tokenDigest(token)])
  ).rows[0];
  return row
    ? {
        email: row.email as string,
        joining: row.name as string,
        proof: addressProof(row.created_by as string),
        // The server owner's own invitations share no limit.
        alone: invitedByOwner(row.created_by as string),
        // Who shares a limit for this invitation: the inviter and the company.
        sources: [
          `by:${memberId(await personBehind(row.created_by as string))}`,
          `for:${row.owner}`,
        ],
      }
    : undefined;
}

// Two lines at most on the narrowest phone, which is the room the form keeps.
const ALREADY_JOINED =
  "This email has an account. Sign in, then reopen the invitation.";

// Counts one code, from the narrowest limit to the widest and the day before the
// minute that everyone shares. A code that is refused counts only toward its
// address for this minute. Returns what to do when the email fails.
async function limitCodes({
  email,
  sources,
  alone,
}: {
  email: string;
  sources: string[];
  alone: boolean;
}) {
  const now = new Date();
  const limits = ACCOUNT_LIMITS.code;
  const everyone = "local-activation-email";
  const own = `${everyone}:${tokenDigest(email)}`;
  const shared = alone ? [] : sources.map((source) => `${everyone}:${source}`);
  const rule = (key: string, limit: number): RateRule => ({
    key,
    bucket: "write",
    limit,
    storage: "refuse",
  });
  const day = (key: string, limit: number): RateRule => ({
    ...rule(`${key}:day`, limit),
    windowMs: DAY_MS,
  });
  await enforceRate(database, rule(own, limits.each), now);
  const counted: RateRule[] = [];
  const takeBack = async () => {
    for (const item of counted.splice(0)) await returnRate(database, item, now);
  };
  for (const item of [
    day(own, limits.eachDay),
    ...shared.map((key) => rule(key, limits.source)),
    ...shared.map((key) => day(key, limits.sourceDay)),
    ...(alone
      ? []
      : [day(everyone, limits.serverDay), rule(everyone, limits.server)]),
  ]) {
    counted.push(item);
    try {
      await enforceRate(database, item, now);
    } catch (error) {
      if (!(error instanceof RateLimitError)) throw error;
      await takeBack();
      if (!item.windowMs) throw error;
      const hours = Math.ceil(error.retryAfter / 3600);
      throw new UserError(
        `No more codes can be sent for now. Try again in ${hours === 1 ? "1 hour" : `${hours} hours`}.`,
        429,
      );
    }
  }
  // An email that failed still counts for its inviter and company this minute.
  return async () => {
    for (const item of counted.splice(0))
      if (item.windowMs || item.key === everyone)
        await returnRate(database, item, now);
  };
}

// Emails the invited address a code. Only someone who can read that mailbox
// can then make the account.
export async function sendActivationCode(link: InvitationLink, token: string) {
  requirePasswords("Passwords are off.");
  const invitation = await pendingInvitation(link, token);
  if (!invitation) {
    await enforceRate(database, {
      key: "local-activation-invalid",
      bucket: "write",
      limit: ACCOUNT_LIMITS.code.unusable,
      storage: "refuse",
    });
    throw new UserError(INVITATION_ENDED, 404);
  }
  if (await findPersonByEmail(invitation.email))
    throw new FormFieldError("email", ALREADY_JOINED, 409);
  const returnCode = await limitCodes(invitation);
  const code = randomBytes(24).toString("hex");
  const db = database();
  await db.query("DELETE FROM lux_local_activations WHERE expires_at<=now()");
  await db.query(
    `INSERT INTO lux_local_activations(token_hash,invitation_hash,email,expires_at)
     VALUES($1,$2,$3,now()+make_interval(mins=>$4))`,
    [
      tokenDigest(code),
      tokenDigest(token),
      invitation.email,
      ACTIVATION_MINUTES,
    ],
  );
  try {
    await sendEmail({
      to: invitation.email,
      subject: "Your Lux verification code",
      text: `Enter this code to create your Lux account: ${code}\n\nIt works for ${ACTIVATION_MINUTES} minutes. If you didn't ask for it, ignore this email.`,
    });
  } catch (error) {
    log.error("The account verification code was not emailed.", error);
    await returnCode();
    throw new UserError(
      "Lux couldn't email the code. Try again, or ask the server owner to check the email settings.",
      502,
    );
  }
}

// Makes an account for the invited address. The person then joins through
// the usual invitation flow, signed in.
export async function createAccountFromInvitation(
  link: InvitationLink,
  token: string,
  password: string,
  code = "",
) {
  const invitation = await pendingInvitation(link, token);
  await limitAttempts(
    "invited-account",
    Boolean(invitation),
    token,
    invitation,
  );
  requirePasswords("Passwords are off.");
  ensure(invitation, INVITATION_ENDED, 404);
  const { email, proof } = invitation;
  const chosen = chosenPassword(password);
  if (await findPersonByEmail(email))
    throw new FormFieldError("email", ALREADY_JOINED, 409);
  ensure(proof, ownerMustInvite, 403);
  const person: LocalPerson = {
    id: randomUUID(),
    email,
    revision: randomUUID(),
    passwordHash: await hashPassword(chosen),
  };
  const store = new PostgresStore("__local_accounts__");
  try {
    await store.transaction(async () => {
      if (proof === "code") {
        const used = await store.query(
          `DELETE FROM lux_local_activations
           WHERE token_hash=$1 AND invitation_hash=$2 AND email=$3 AND expires_at>statement_timestamp()`,
          [tokenDigest(code.trim().toLowerCase()), tokenDigest(token), email],
        );
        if (!used.rowCount)
          throw new FormFieldError(
            "code",
            "That code doesn't work. Check it, or send a new one.",
          );
      }
      // The invitation may have ended since it was read.
      const created = await store.query(
        `INSERT INTO lux_local_people(id,email,password_hash,sign_in_revision,email_verified)
         SELECT $2::uuid,$3,$4,$5::uuid,true FROM (${INVITATION_LINKS[link]}) invitation`,
        [
          tokenDigest(token),
          person.id,
          person.email,
          person.passwordHash,
          person.revision,
        ],
      );
      ensure(created.rowCount, INVITATION_ENDED, 404);
      await store.query("DELETE FROM lux_local_activations WHERE email=$1", [
        email,
      ]);
    });
  } catch (error) {
    // Two tabs creating the same account: the unique email index decides.
    if ((error as { code?: string }).code === "23505")
      throw new FormFieldError("email", ALREADY_JOINED, 409);
    throw error;
  }
  return startSession(person);
}

// --- Single sign-on ----------------------------------------------------------------

const ssoLink = (identity: SsoIdentity) => [identity.issuer, identity.subject];

// Who someone verified by the identity provider is on this server, checked
// in order: the person already linked to that account; the server owner, by
// address; a person with that address, who is then linked; or, from an
// invitation link sent to that address, a new person. Anyone else needs an
// invitation first.
export async function signInWithSso(identity: SsoIdentity) {
  const linked = (
    await database().query(
      "SELECT * FROM lux_local_people WHERE sso_issuer=$1 AND sso_subject=$2 AND removed_at IS NULL",
      ssoLink(identity),
    )
  ).rows[0];
  const owner = identity.email === ownerSettings().email;
  const existing = await findPersonByEmail(identity.email);
  const link = invitationInPath(identity.returnPath);
  const invitation = link && (await pendingInvitation(link.link, link.token));
  await limitAttempts(
    "sso-sign-in",
    Boolean(linked) ||
      owner ||
      (existing
        ? !existing.sso
        : invitation?.email.toLowerCase() === identity.email),
    ssoLink(identity).join(" "),
  );
  if (linked) return startSession(personRow(linked));
  if (owner) return startSession(ownerPerson());
  if (existing) {
    if (existing.sso) throw new SsoError("other-account");
    const updated = await database()
      .query(
        `UPDATE lux_local_people SET sso_issuer=$2,sso_subject=$3
         WHERE id=$1 AND removed_at IS NULL AND sso_subject IS NULL`,
        [existing.id, ...ssoLink(identity)],
      )
      .catch((error: { code?: string }) => {
        if (error.code === "23505") return { rowCount: 0 };
        throw error;
      });
    if (!updated.rowCount) throw new SsoError("other-account");
    return startSession(existing);
  }

  if (!invitation) throw new SsoError("no-account");
  if (invitation.email.toLowerCase() !== identity.email)
    throw new SsoError("other-address");
  const person: LocalPerson = {
    id: randomUUID(),
    email: identity.email,
    revision: randomUUID(),
    passwordHash: null,
    sso: { issuer: identity.issuer, subject: identity.subject },
  };
  try {
    // The invitation may have ended since it was read.
    const created = await database().query(
      `INSERT INTO lux_local_people(id,email,password_hash,sign_in_revision,sso_issuer,sso_subject,email_verified)
       SELECT $2::uuid,$3,NULL,$4::uuid,$5,$6,true FROM (${INVITATION_LINKS[link.link]}) invitation`,
      [
        tokenDigest(link.token),
        person.id,
        person.email,
        person.revision,
        ...ssoLink(identity),
      ],
    );
    if (!created.rowCount) throw new SsoError("no-account");
  } catch (error) {
    // Two tabs creating the same account: the unique indexes decide.
    if ((error as { code?: string }).code === "23505")
      throw new UserError(ALREADY_JOINED, 409);
    throw error;
  }
  return startSession(person);
}

// Whether this person can sign in with a Lux password now.
export async function passwordSignIn(id: string) {
  if (id === OWNER_ID) return true;
  return Boolean((await findPerson(id))?.passwordHash) && !passwordsOff();
}

// --- Changing and resetting passwords ------------------------------------------

const ownerPasswordNote =
  "The owner's password is the LUX_OWNER_PASSWORD setting. Change it there and restart the server.";

// Changes a person's own password. Their other sessions end; this browser
// gets a new session.
export async function changePassword(
  id: string,
  current: string,
  next: string,
) {
  ensure(id !== OWNER_ID, ownerPasswordNote, 409);
  requirePasswords("There's no Lux password to change.");
  const person = await findPerson(id);
  ensure(person, "Account not found.", 404);
  await limitAddress(person.email, person);
  if (!(await passwordMatches(current, person.passwordHash)))
    throw new FormFieldError(
      "current_password",
      "Your current password is incorrect.",
      401,
    );
  const hash = await hashPassword(chosenPassword(next));
  const { rows } = await database().query<{ revision: string }>(
    `UPDATE lux_local_people SET password_hash=$2,sign_in_revision=$3
     WHERE id=$1 AND removed_at IS NULL AND sign_in_revision=$4
     RETURNING sign_in_revision AS revision`,
    [id, hash, randomUUID(), person.revision],
  );
  const updated = rows[0];
  ensure(
    updated,
    "Your account changed. Sign in again to change your password.",
    409,
  );
  return startSession({ id, revision: updated.revision });
}

// A reset link is pending until it is used, it expires, or the owner makes a
// newer link for the same person. Using it sets the password and ends every
// session the person had.
export async function createPasswordReset(id: string) {
  ensure(id !== OWNER_ID, ownerPasswordNote, 409);
  requirePasswords("Reset links are off.");
  const token = randomBytes(32).toString("base64url");
  const store = new PostgresStore("__local_accounts__");
  await store.transaction(async () => {
    const person = (
      await store.query(
        "SELECT id FROM lux_local_people WHERE id=$1 AND removed_at IS NULL FOR UPDATE",
        [z.uuid().parse(id)],
      )
    ).rows[0];
    ensure(person, "Account not found.", 404);
    await store.query(
      "DELETE FROM lux_local_password_resets WHERE person_id=$1 AND used_at IS NULL",
      [id],
    );
    await store.query(
      "INSERT INTO lux_local_password_resets(id,person_id,token_hash,expires_at) VALUES($1,$2,$3,now()+make_interval(hours=>$4))",
      [randomUUID(), id, tokenDigest(token), RESET_HOURS],
    );
  });
  return `${process.env.APP_ORIGIN}/reset-password?token=${token}`;
}

// The address a reset link is for, while the link can still be used.
export async function pendingReset(token: string) {
  if (!linkToken.test(token)) return;
  const row = (
    await database().query(
      `SELECT p.email FROM lux_local_password_resets r JOIN lux_local_people p ON p.id=r.person_id
       WHERE r.token_hash=$1 AND r.used_at IS NULL AND r.expires_at>now() AND p.removed_at IS NULL`,
      [tokenDigest(token)],
    )
  ).rows[0];
  return row ? { email: row.email as string } : undefined;
}

const resetEnded =
  "This reset link has expired or was already used. Ask the server owner for a new one.";

export async function resetPassword(token: string, password: string) {
  const pending = await pendingReset(token);
  await limitAttempts("password-reset", Boolean(pending), token);
  requirePasswords("Reset links are off.");
  ensure(pending, resetEnded, 404);
  const chosen = chosenPassword(password);
  const hash = await hashPassword(chosen);
  const store = new PostgresStore("__local_accounts__");
  // Using the link and setting the password happen together, so a link can't
  // be used twice and a failed update leaves it usable.
  const id = await store.transaction(async () => {
    const reset = (
      await store.query(
        `SELECT r.id,r.person_id FROM lux_local_password_resets r JOIN lux_local_people p ON p.id=r.person_id
         WHERE r.token_hash=$1 AND r.used_at IS NULL AND r.expires_at>now() AND p.removed_at IS NULL
         FOR UPDATE OF r,p`,
        [tokenDigest(token)],
      )
    ).rows[0];
    ensure(reset, resetEnded, 404);
    await store.query(
      "UPDATE lux_local_password_resets SET used_at=now() WHERE id=$1",
      [reset.id],
    );
    await store.query(
      "UPDATE lux_local_people SET password_hash=$2,sign_in_revision=$3 WHERE id=$1",
      [reset.person_id, hash, randomUUID()],
    );
    return reset.person_id as string;
  });
  const person = await findPerson(id);
  ensure(person, "Account not found.", 404);
  return startSession(person);
}

// --- Server administration ------------------------------------------------------

export async function listPeople() {
  const owner = ownerPerson();
  const sso = ssoSettings();
  const rows = (
    await database().query(
      `SELECT id,email,created_at,password_hash IS NOT NULL AS password,sso_subject IS NOT NULL AS sso,
         (SELECT count(*)::int FROM lux_finding_team_members m WHERE m.owner='local:'||p.id) AS queue_members
       FROM lux_local_people p WHERE removed_at IS NULL ORDER BY created_at,id LIMIT 1000`,
    )
  ).rows;
  // How each person can sign in now.
  const signIn = (password: boolean, linked: boolean) => ({
    password: password && !sso?.required,
    sso: Boolean(sso) && linked,
  });
  return [
    {
      id: owner.id,
      email: owner.email,
      owner: true,
      joinedAt: null,
      queueMembers: 0,
      signIn: { password: true, sso: Boolean(sso) },
    },
    ...rows.map((row) => ({
      id: row.id as string,
      email: row.email as string,
      owner: false,
      joinedAt: (row.created_at as Date).toISOString(),
      queueMembers: row.queue_members as number,
      signIn: signIn(row.password as boolean, row.sso as boolean),
    })),
  ];
}

// The person is out, but a later step of their removal failed.
export class UnfinishedRemovalError extends UserError {
  constructor(email: string) {
    super(
      `${email} can't sign in any more, but Lux couldn't finish removing them. It will keep trying.`,
      503,
    );
  }
}

// Removes a person from the server: their sessions end, they leave every
// workspace and findings queue, and their API tokens, agent connections, and
// chat bindings stop working. Everything in their own workspace that starts runs
// or sends messages stops, and their own findings queue closes for its members.
// Their findings and history stay stored. Company workspace records stay with the
// workspace. The address can be invited again.
// Removing someone already removed finishes any step that failed before.
export async function removePerson(id: string) {
  ensure(id !== OWNER_ID, "The server owner can't be removed.", 409);
  z.uuid().parse(id);
  const owner = localOwner(id);
  const store = new PostgresStore(owner);
  // This ends their access, so it stays a step of its own. The later steps can
  // fail and be repeated.
  const found = await store.query(
    `UPDATE lux_local_people SET removed_at=COALESCE(removed_at,now()),sign_in_revision=$2,password_hash=NULL
     WHERE id=$1 RETURNING email`,
    [id, randomUUID()],
  );
  const person = found.rows[0] as { email: string } | undefined;
  ensure(person, "Account not found.", 404);
  const { revokeActorWorkspaces } = await import("./workspaces.ts");
  const { stopRemovedPersonWork } = await import("./removed-person-work.ts");
  const { closeFindingQueue, leaveFindingQueues } =
    await import("./finding-queue.ts");
  // The regular job repeats each of these steps until it succeeds.
  const steps = [
    () => endCredentials(owner),
    () => revokeActorWorkspaces(owner, localOwner(OWNER_ID)),
    () => stopRemovedPersonWork(store),
    () => closeFindingQueue(store, "lux"),
    () => leaveFindingQueues(store, id, "lux"),
  ];
  try {
    await finishEach(steps, (step) => step());
  } catch (error) {
    log.error("Removing a person needs another attempt.", error);
    throw new UnfinishedRemovalError(person.email);
  }
}

// Does the work for every item, then reports the first failure.
async function finishEach<T>(
  items: T[],
  work: (item: T) => Promise<void>,
  stop = Infinity,
) {
  let failure: Error | undefined;
  for (const item of items) {
    if (Date.now() > stop) break;
    try {
      await work(item);
    } catch (error) {
      failure ??= error as Error;
    }
  }
  if (failure) throw failure;
}

// Ends what a removed person could sign in with, and cancels the open invitations
// sent to them before the removal.
async function endCredentials(owner: string) {
  const store = new PostgresStore(owner);
  const { cancelInvitationsTo } = await import("./administrator-access.ts");
  await store.transaction(async () => {
    if (!(await isPersonRemoved(store))) return;
    await store.query(
      "DELETE FROM lux_webhooks WHERE owner=$1 AND kind IN ('slack','discord') AND oauth_managed=true",
      [owner],
    );
    for (const table of ["lux_customer_tokens", "lux_agent_connections"])
      await store.query(
        `UPDATE ${table} SET revoked_at=now() WHERE owner=$1 AND revoked_at IS NULL`,
        [owner],
      );
    await cancelInvitationsTo(store, owner, []);
  });
}

// Repeats that step for people whose removal did not finish.
export async function endFormerCredentials() {
  if (identityKind() !== "local") return;
  // Joins keep this fast on a server with many people and tokens.
  const left = await database().query<{ owner: string }>(
    `WITH gone AS (
       SELECT 'local:'||id AS owner,lower(email) AS email,removed_at
       FROM lux_local_people WHERE removed_at IS NOT NULL)
     SELECT owner FROM (
       SELECT owner FROM gone JOIN lux_customer_tokens t USING(owner) WHERE t.revoked_at IS NULL
       UNION SELECT owner FROM gone JOIN lux_agent_connections c USING(owner) WHERE c.revoked_at IS NULL
       UNION SELECT owner FROM gone JOIN lux_webhooks w USING(owner)
         WHERE w.kind IN ('slack','discord') AND w.oauth_managed=true
       UNION SELECT g.owner FROM gone g JOIN lux_workspace_invitations i ON lower(i.email)=g.email
         WHERE i.created_at<=g.removed_at AND i.accepted_at IS NULL AND i.revoked_at IS NULL
       UNION SELECT g.owner FROM gone g JOIN lux_finding_team_invites i ON lower(i.email)=g.email
         WHERE i.created_at<=g.removed_at AND i.accepted_at IS NULL AND i.cancelled_at IS NULL) unfinished
     ORDER BY random() LIMIT 100`,
  );
  await finishEach(
    left.rows,
    ({ owner }) => endCredentials(owner),
    Date.now() + 3000,
  );
}

// Ends the company memberships that people who were removed still have.
export async function leaveFormerWorkspaces() {
  if (identityKind() !== "local") return;
  const left = await database().query<{ id: string }>(
    `SELECT p.id FROM lux_local_people p WHERE p.removed_at IS NOT NULL
       AND EXISTS(SELECT 1 FROM lux_workspace_members m
         WHERE m.actor='local:'||p.id AND m.revoked_at IS NULL)
     ORDER BY random() LIMIT 100`,
  );
  const { revokeActorWorkspaces } = await import("./workspaces.ts");
  await finishEach(
    left.rows,
    ({ id }) => revokeActorWorkspaces(localOwner(id), localOwner(OWNER_ID)),
    Date.now() + 3000,
  );
}

// Stops the work in the workspaces of people who were removed.
export async function stopFormerWork() {
  if (identityKind() !== "local") return;
  const { removedPersonWorkspaces, stopRemovedPersonWork } =
    await import("./removed-person-work.ts");
  await finishEach(
    await removedPersonWorkspaces(),
    (owner) => stopRemovedPersonWork(new PostgresStore(owner)),
    Date.now() + 3000,
  );
}

// Closes the queues of people who were removed from this server. Company queues
// and the server owner's queue don't belong to anyone in lux_local_people.
export async function closeFormerQueues() {
  if (identityKind() !== "local") return;
  const open = await database().query<{ id: string }>(
    `SELECT p.id FROM lux_local_people p WHERE p.removed_at IS NOT NULL AND (
       EXISTS(SELECT 1 FROM lux_finding_team_members m WHERE m.owner='local:'||p.id)
       OR EXISTS(SELECT 1 FROM lux_finding_team_invites i
         WHERE i.owner='local:'||p.id AND i.accepted_at IS NULL AND i.cancelled_at IS NULL)
       OR EXISTS(SELECT 1 FROM lux_alert_recipients r
         WHERE r.owner='local:'||p.id AND r.removed_at IS NULL))
     ORDER BY random() LIMIT 100`,
  );
  const { closeFindingQueue } = await import("./finding-queue.ts");
  await finishEach(
    open.rows,
    ({ id }) => closeFindingQueue(new PostgresStore(localOwner(id)), "lux"),
    Date.now() + 3000,
  );
}

// Keeps findings queue members in step with the people on this server.
export async function removeFormerQueueMembers() {
  if (identityKind() !== "local") return;
  // One member of each queue first, so a queue that keeps failing doesn't hold up
  // the others.
  const left = await database().query(
    `SELECT m.owner,m.user_id FROM lux_finding_team_members m
     JOIN lux_local_people p ON p.id::text=m.user_id
     WHERE p.removed_at IS NOT NULL
     ORDER BY row_number() OVER (PARTITION BY m.owner ORDER BY random()),random() LIMIT 100`,
  );
  const { notFound, removeFindingTeamMember } =
    await import("./finding-queue.ts");
  await finishEach(
    left.rows,
    async ({ owner, user_id: id }) => {
      try {
        await removeFindingTeamMember(new PostgresStore(owner), id, "lux");
      } catch (error) {
        // Someone else removed them first.
        if (!notFound(error)) throw error;
      }
    },
    Date.now() + 3000,
  );
}

// --- The identity directory --------------------------------------------------

export async function localAccount(owner: string) {
  const person = await findPerson(requirePersonId(owner));
  ensure(person, "Account access is disabled.", 403);
  return account(person);
}

export const localDirectory: IdentityDirectory = {
  requireActiveAccount: localAccount,
  async addresses(owner) {
    const person = await findPerson(requirePersonId(owner));
    return person ? [person.email] : [];
  },
  async requireActiveSession(owner, session) {
    const person = await findPerson(requirePersonId(owner));
    const expires = session.split(".")[2];
    ensure(
      person &&
        expires &&
        /^[0-9]+$/.test(expires) &&
        Number(expires) * 1000 > Date.now() &&
        session === sessionId(person, expires),
      "The session that requested this start has expired or been revoked.",
      403,
    );
  },
};
