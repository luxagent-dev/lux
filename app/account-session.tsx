"use client";

import {
  createContext,
  useContext,
  useLayoutEffect,
  type ReactNode,
} from "react";
import {
  invitationSignIn,
  resumeInvitation,
  workspaceInvitation,
} from "./workspace-invitation-return";
import { useClerk, useUser } from "@clerk/nextjs";

// The signed-in person as the browser sees them. Client components read the
// account through this context, never from a sign-in SDK directly.
export interface AccountSession {
  email?: string;
  signOut: () => Promise<void>;
}

const AccountSessionContext = createContext<AccountSession | null>(null);

export function useAccountSession() {
  const session = useContext(AccountSessionContext);
  if (!session) throw new Error("An account session provider is required.");
  return session;
}

// Clerk hooks need ClerkProvider above them.
export function ClerkAccountSession({ children }: { children: ReactNode }) {
  const { user } = useUser();
  const clerk = useClerk();
  useLayoutEffect(resumeInvitation, []);
  return (
    <AccountSessionContext.Provider
      value={{
        email: user?.primaryEmailAddress?.emailAddress,
        signOut: async () => {
          const invitation = workspaceInvitation();
          // Clerk queues an early signOut but resolves it immediately.
          // Wait for the client so we can observe the actual logout result.
          if (!clerk.loaded)
            await new Promise<void>((resolve, reject) => {
              const ready = (status: string) => {
                if (status === "loading") return;
                clerk.off("status", ready);
                if (status === "error")
                  reject(new Error("Clerk is unavailable."));
                else resolve();
              };
              clerk.on("status", ready, { notify: true });
            });
          const next = invitation ? invitationSignIn(invitation) : "/";
          // Another tab may have signed out already. Clerk returns without
          // navigating in that case. Otherwise it owns the redirect.
          if (!clerk.client?.sessions.length) {
            window.location.assign(next);
            return;
          }
          if (next === "/") await clerk.signOut();
          else await clerk.signOut({ redirectUrl: next });
        },
      }}
    >
      {children}
    </AccountSessionContext.Provider>
  );
}

// A person on a server that keeps its own accounts. Signing out ends the
// session on the server.
export function LocalAccountSession({
  email,
  signOut,
  children,
}: {
  email?: string;
  signOut: (workspaceInvite?: string) => Promise<void>;
  children: ReactNode;
}) {
  const leave = () => signOut(workspaceInvitation() ?? undefined);
  return (
    <AccountSessionContext.Provider value={{ email, signOut: leave }}>
      {children}
    </AccountSessionContext.Provider>
  );
}
