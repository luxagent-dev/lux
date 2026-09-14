import type { ReactNode } from "react";
import { ClerkProvider } from "@clerk/nextjs";
import "@cloudflare/kumo/styles/standalone";
import "../web/style.css";
export const metadata = {
  title: "Lux · Agents",
  description: "Scoped software tests with verified findings.",
};
export default function Layout({ children }: { children: ReactNode }) {
  return (
    <html lang="en" data-mode="dark">
      <body>
        <ClerkProvider
          signInUrl="/sign-in"
          signUpUrl="/sign-up"
          signInFallbackRedirectUrl="/"
          signUpFallbackRedirectUrl="/"
          afterSignOutUrl="/"
        >
          {children}
        </ClerkProvider>
      </body>
    </html>
  );
}
