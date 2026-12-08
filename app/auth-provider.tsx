import type { ReactNode } from "react";
import { ClerkProvider } from "@clerk/nextjs";
import { identityKind } from "../src/identity.ts";
import { passwordAccount } from "../src/password-identity.ts";
import { ClerkAccountSession, PasswordAccountSession } from "./account-session";
import { signOutOfPasswordSession } from "./password-session";

// Provides the signed-in account to client components, from whichever sign-in
// system this server uses. Render it from a server component.
export default function AuthProvider({ children }: { children: ReactNode }) {
  if (identityKind() === "password")
    return (
      <PasswordAccountSession
        email={passwordAccount().primaryEmail}
        signOut={signOutOfPasswordSession}
      >
        {children}
      </PasswordAccountSession>
    );
  return (
    <ClerkProvider
      signInUrl="/sign-in"
      signUpUrl="/sign-up"
      signInFallbackRedirectUrl="/"
      signUpFallbackRedirectUrl="/"
      afterSignOutUrl="/"
    >
      <ClerkAccountSession>{children}</ClerkAccountSession>
    </ClerkProvider>
  );
}
