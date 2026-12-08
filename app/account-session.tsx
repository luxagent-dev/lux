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

// A password server's one owner. The server reads the email from its settings,
// and signing out ends the session on the server.
export function PasswordAccountSession({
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
