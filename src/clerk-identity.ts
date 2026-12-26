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
  async requireActiveAccount(owner) {
    return clerkAccount(await activeUser(owner));
  },
  async addresses(owner) {
    try {
      const user = await clerkClient().users.getUser(requirePersonId(owner));
      return user.emailAddresses.map((email) => email.emailAddress);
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
