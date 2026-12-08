import type { ReactNode } from "react";
import { ClerkProvider } from "@clerk/nextjs";
import { ClerkAccountSession } from "./account-session";

export default function AuthProvider({ children }: { children: ReactNode }) {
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
