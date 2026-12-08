import { cache } from "react";
import { auth } from "@clerk/nextjs/server";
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

const sessions: Record<IdentityKind, BrowserSessions> = {
  clerk: clerkSessions,
};

export const currentIdentity = cache(() => sessions[identityKind()].current());

// For pages: sends a signed-out visitor to sign in, then back to returnPath.
export async function requireIdentity(returnPath: string) {
  const identity = await currentIdentity();
  if (!identity) redirect(authUrl("/sign-in", returnPath));
  return identity;
}
