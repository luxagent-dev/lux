import { ensure } from "./domain.ts";

// Who signs people in. Every account-owner string, account lookup, and
// session check goes through this module, so the sign-in system is chosen in
// one place.
//
// clerk: Clerk accounts, for the hosted service and its company workspaces.
// password: one owner who signs in with a password, for a self-hosted server.
export type IdentityKind = "clerk" | "password";

export function identityKind(): IdentityKind {
  const value = process.env.LUX_IDENTITY || "clerk";
  if (value === "clerk" || value === "password") return value;
  throw new Error('LUX_IDENTITY must be "clerk" or "password".');
}

// Settings each sign-in system needs before anyone can sign in.
const identitySettings: Record<IdentityKind, string[]> = {
  clerk: [
    "NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY",
    "CLERK_SECRET_KEY",
    "CLERK_WEBHOOK_SIGNING_SECRET",
  ],
  password: ["LUX_OWNER_PASSWORD"],
};

export function missingIdentitySettings() {
  return identitySettings[identityKind()].filter((name) => !process.env[name]);
}

// A password server has exactly one person, so features that bring in other
// people (invitations, single sign-on, directory sync) are unavailable there.
export function signsInManyPeople() {
  return identityKind() === "clerk";
}

export function requireManyPeople() {
  ensure(
    signsInManyPeople(),
    "This server has one owner who signs in with a password. Invitations, single sign-on and directory sync need Clerk sign-in.",
    409,
  );
}

// A person's account owner is "<kind>:<person ID>". Stored rows keep this
// string, so the format must not change for an existing install.
const personIds: Record<IdentityKind, RegExp> = {
  clerk: /^user_[A-Za-z0-9_-]+$/,
  password: /^owner$/,
};

export function personOwner(personId: string, kind = identityKind()) {
  ensure(personIds[kind].test(personId), "Account access is invalid.", 401);
  return `${kind}:${personId}`;
}

// The person ID inside an owner, or undefined when the owner is not a person
// of this install's sign-in system (for example a company workspace).
export function personId(owner: string, kind = identityKind()) {
  const prefix = `${kind}:`;
  if (!owner.startsWith(prefix)) return undefined;
  const id = owner.slice(prefix.length);
  return personIds[kind].test(id) ? id : undefined;
}

export const isPersonOwner = (owner: string) => personId(owner) !== undefined;

// Finding readers, assignees and team members are stored by a person's bare
// ID. Any other owner, such as a company workspace, keeps its full string.
export const memberId = (owner: string) => personId(owner) ?? owner;

export function requirePersonId(owner: string) {
  const id = personId(owner);
  ensure(id, "Account access is invalid.", 401);
  return id;
}

// What Lux needs to know about a signed-in person.
export interface Account {
  // How the person is named to themselves, for example on a consent screen.
  label: string;
  // The primary address, verified or not; shown to the person themselves.
  primaryEmail?: string;
  // The primary address only once its owner has verified it.
  verifiedEmail?: string;
}

export interface IdentityDirectory {
  // Fails with 403 when the account is missing, banned, locked, or removed.
  requireActiveAccount(owner: string): Promise<Account>;
  // Fails with 403 unless the browser session is live and belongs to owner.
  requireActiveSession(owner: string, sessionId: string): Promise<void>;
}

const directories: Record<IdentityKind, () => Promise<IdentityDirectory>> = {
  clerk: async () => (await import("./clerk-identity.ts")).clerkDirectory,
  password: async () =>
    (await import("./password-identity.ts")).passwordDirectory,
};

export function identityDirectory() {
  return directories[identityKind()]();
}
