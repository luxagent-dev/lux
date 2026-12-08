import { cache } from "react";
import { auth } from "@clerk/nextjs/server";
import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import {
  identityKind,
  personOwner,
  type IdentityKind,
} from "../src/identity.ts";
import { authUrl } from "./auth-redirect.ts";

// The person signed in to this request. Pages and routes read the browser
// session only through this module, never from a sign-in SDK directly.
export interface SignedIn {
  owner: string;
  personId: string;
  // Present when the sign-in system can later recheck this browser session.
  sessionId?: string;
}

interface BrowserSessions {
  current(): Promise<SignedIn | null>;
}

const clerkSessions: BrowserSessions = {
  async current() {
    const { userId, sessionId } = await auth();
    if (!userId) return null;
    return {
      owner: personOwner(userId, "clerk"),
      personId: userId,
      sessionId: sessionId || undefined,
    };
  },
};

const localSessions: BrowserSessions = {
  async current() {
    const { SESSION_COOKIE, localOwner, readSession } =
      await import("../src/local-accounts.ts");
    const session = await readSession(
      (await cookies()).get(SESSION_COOKIE)?.value,
    );
    if (!session) return null;
    return {
      owner: localOwner(session.personId),
      personId: session.personId,
      sessionId: session.sessionId,
    };
  },
};

const sessions: Record<IdentityKind, BrowserSessions> = {
  clerk: clerkSessions,
  local: localSessions,
};

export const currentIdentity = cache(() => sessions[identityKind()].current());

// Where a signed-out visitor goes to reach returnPath. On a self-hosted
// server an invitation link opens account creation, since most people who
// receive one don't have an account yet.
export async function signInUrl(returnPath: string) {
  if (identityKind() === "local") {
    const { invitationInPath } = await import("../src/local-accounts.ts");
    if (invitationInPath(returnPath)) return authUrl("/sign-up", returnPath);
  }
  return authUrl("/sign-in", returnPath);
}

// For pages: sends a signed-out visitor to sign in, then back to returnPath.
export async function requireIdentity(returnPath: string) {
  const identity = await currentIdentity();
  if (!identity) redirect(await signInUrl(returnPath));
  return identity;
}
