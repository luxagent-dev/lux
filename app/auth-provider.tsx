import type { ComponentProps, ReactNode } from "react";
import { ClerkProvider } from "@clerk/nextjs";
import { identityKind } from "../src/identity.ts";
import { ClerkAccountSession, LocalAccountSession } from "./account-session";
import { currentIdentity } from "./identity";
import { signOutOfLocalSession } from "./local-session";

// Provides the signed-in account to client components, from whichever sign-in
// system this server uses. Render it from a server component.
export default async function AuthProvider({
  localization,
  children,
}: {
  // Wording for Clerk's components in place of its defaults.
  localization?: ComponentProps<typeof ClerkProvider>["localization"];
  children: ReactNode;
}) {
  if (identityKind() === "local") {
    const identity = await currentIdentity();
    const { localAccount } = await import("../src/local-accounts.ts");
    const account = identity ? await localAccount(identity.owner) : undefined;
    return (
      <LocalAccountSession
        email={account?.primaryEmail}
        signOut={signOutOfLocalSession}
      >
        {children}
      </LocalAccountSession>
    );
  }
  return (
    <ClerkProvider
      signInUrl="/sign-in"
      signUpUrl="/sign-up"
      signInFallbackRedirectUrl="/"
      signUpFallbackRedirectUrl="/"
      afterSignOutUrl="/"
      localization={localization}
    >
      <ClerkAccountSession>{children}</ClerkAccountSession>
    </ClerkProvider>
  );
}
