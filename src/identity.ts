import { ensure } from "./domain.ts";

// Who signs people in. Every account-owner string, account lookup, and
// session check goes through this module, so the sign-in system is chosen in
// one place.
//
// clerk: Clerk accounts, for the hosted service and its company workspaces.
// local: accounts kept by a self-hosted server. The owner comes from its
// settings; everyone else joins through a workspace invitation.
export type IdentityKind = "clerk" | "local";

export function identityKind(): IdentityKind {
  const value = process.env.LUX_IDENTITY || "clerk";
  if (value === "clerk" || value === "local") return value;
  throw new Error('LUX_IDENTITY must be "clerk" or "local".');
}

// Settings each sign-in system needs before anyone can sign in.
const identitySettings: Record<IdentityKind, string[]> = {
  clerk: [
    "NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY",
    "CLERK_SECRET_KEY",
    "CLERK_WEBHOOK_SIGNING_SECRET",
  ],
  local: ["LUX_OWNER_EMAIL", "LUX_OWNER_PASSWORD"],
};

export function missingIdentitySettings() {
  return identitySettings[identityKind()].filter((name) => !process.env[name]);
}

// Single sign-on and directory sync for company workspaces are Clerk
// organization features, so only Clerk sign-in offers them. A server with its
// own accounts has server-wide single sign-on instead (local-sso.ts).
export function usesClerkOrganizations() {
  return identityKind() === "clerk";
}

export function requireClerkOrganizations() {
  ensure(
    usesClerkOrganizations(),
    "Workspace single sign-on and directory sync need Clerk sign-in. On this server, single sign-on covers the whole server: set the LUX_OIDC_ settings.",
    409,
  );
}

// A person's account owner is "<kind>:<person ID>". Stored rows keep this
// string, so the format must not change for an existing install.
const personIds: Record<IdentityKind, RegExp> = {
  clerk: /^user_[A-Za-z0-9_-]+$/,
  local:
    /^(?:owner|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/,
};

export const personIdPattern = () => personIds[identityKind()];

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
  // A GitHub identity verified by the sign-in provider, if linked.
  githubUserId?(owner: string): Promise<string | undefined>;
  // Fails with 403 when the account is missing, banned, locked, or removed.
  requireActiveAccount(owner: string): Promise<Account>;
  // Fails with 403 unless the browser session is live and belongs to owner.
  requireActiveSession(owner: string, sessionId: string): Promise<void>;
  // Every verified address of the account, or none when there is no account.
  addresses(owner: string): Promise<string[]>;
}

const directories: Record<IdentityKind, () => Promise<IdentityDirectory>> = {
  clerk: async () => (await import("./clerk-identity.ts")).clerkDirectory,
  local: async () => (await import("./local-accounts.ts")).localDirectory,
};

export function identityDirectory() {
  return directories[identityKind()]();
}

// Whether this person's invitations only work for people who have an account.
export async function inviteesNeedAccount(inviter: string) {
  if (identityKind() !== "local") return false;
  return (await import("./local-accounts.ts")).inviteesNeedAccount(inviter);
}
