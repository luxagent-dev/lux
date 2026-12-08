"use client";

import { createContext, useContext, type ReactNode } from "react";
import { useClerk, useUser } from "@clerk/nextjs";

// The signed-in person as the browser sees them. Client components read the
// account through this context, never from a sign-in SDK directly.
export interface AccountSession {
  email?: string;
  signOut: () => void;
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
  const { signOut } = useClerk();
  return (
    <AccountSessionContext.Provider
      value={{
        email: user?.primaryEmailAddress?.emailAddress,
        signOut: () => void signOut(),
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
  signOut: () => Promise<void>;
  children: ReactNode;
}) {
  return (
    <AccountSessionContext.Provider
      value={{ email, signOut: () => void signOut() }}
    >
      {children}
    </AccountSessionContext.Provider>
  );
}
