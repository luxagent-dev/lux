import * as z from "zod";
import { ensure } from "./domain.ts";
import { createClerkClient } from "@clerk/backend";
import {
  requirePersonId,
  type Account,
  type IdentityDirectory,
} from "./identity.ts";

// Hosted sign-in. Backend identity operations also run in worker and
// offline-test processes, so keep Next request state out of this module.
// Company SSO and directory sync use Clerk organizations directly.
export const clerkClient = () =>
  createClerkClient({ secretKey: process.env.CLERK_SECRET_KEY });

type ClerkUser = Awaited<
  ReturnType<ReturnType<typeof clerkClient>["users"]["getUser"]>
>;

// This SDK version preserves deprovisioned in raw JSON but omits its typed field.
export function requireIdentityEnabled(user: {
  banned: boolean;
  locked: boolean;
  raw: unknown;
}) {
  const state = z
    .object({ deprovisioned: z.boolean().optional() })
    .parse(user.raw || {});
  ensure(
    !user.banned && !user.locked && !state.deprovisioned,
    "Account access is disabled.",
    403,
  );
}

export function clerkAccount(user: ClerkUser): Account {
  const primary = user.emailAddresses.find(
    (email) => email.id === user.primaryEmailAddressId,
  );
  return {
    label: primary?.emailAddress || user.username || user.id,
    primaryEmail: primary?.emailAddress,
    verifiedEmail:
      primary?.verification?.status === "verified"
        ? primary.emailAddress
        : undefined,
  };
}

// The verified addresses of an account.
export const verifiedAddresses = (user: ClerkUser) =>
  user.emailAddresses
    .filter((email) => email.verification?.status === "verified")
    .map((email) => email.emailAddress);

// The one enabled account that has verified this address. Clerk may also return
// accounts with a similar or unverified address, so check each one.
export async function accountWithEmail(email: string) {
  const { data } = await clerkClient().users.getUserList({
    emailAddress: [email],
    limit: 100,
  });
  const found = data.filter((user) =>
    verifiedAddresses(user).some(
      (address) => address.toLowerCase() === email.toLowerCase(),
    ),
  );
  ensure(
    found.length === 1,
    found.length
      ? "More than one Lux account uses this email."
      : "No Lux account has verified this email.",
    found.length ? 409 : 404,
  );
  const user = found[0]!;
  requireIdentityEnabled(user);
  return { userId: user.id, email, name: user.fullName };
}

// The primary address of each account. Clerk takes 100 accounts in a request.
export async function accountEmails(userIds: string[]) {
  const pages = await Promise.all(
    Array.from({ length: Math.ceil(userIds.length / 100) }, (_, page) =>
      clerkClient().users.getUserList({
        userId: userIds.slice(page * 100, (page + 1) * 100),
        limit: 100,
      }),
    ),
  );
  return new Map(
    pages.flatMap(({ data }) =>
      data.map((user) => [user.id, clerkAccount(user).primaryEmail]),
    ),
  );
}

async function activeUser(owner: string) {
  try {
    const user = await clerkClient().users.getUser(requirePersonId(owner));
    requireIdentityEnabled(user);
    return user;
  } catch (error) {
    if ((error as { status?: number }).status === 404)
      ensure(false, "Account access is disabled.", 403);
    throw error;
  }
}

export const clerkDirectory: IdentityDirectory = {
  async githubUserId(owner) {
    const user = await activeUser(owner);
    const linked = user.externalAccounts.filter(
      (account) =>
        (account.provider === "oauth_github" ||
          account.provider === "github") &&
        account.verification?.status === "verified",
    );
    if (linked.length === 1) return linked[0]!.providerUserId;
  },
  async requireActiveAccount(owner) {
    return clerkAccount(await activeUser(owner));
  },
  async addresses(owner) {
    try {
      const user = await clerkClient().users.getUser(requirePersonId(owner));
      return verifiedAddresses(user);
    } catch (error) {
      if ((error as { status?: number }).status === 404) return [];
      throw error;
    }
  },
  async requireActiveSession(owner, sessionId) {
    const [session] = await Promise.all([
      clerkClient().sessions.getSession(sessionId),
      activeUser(owner),
    ]);
    ensure(
      session.userId === requirePersonId(owner) &&
        session.status === "active" &&
        !session.actor &&
        session.expireAt > Date.now(),
      "The session that requested this start has expired or been revoked.",
      403,
    );
  },
};
