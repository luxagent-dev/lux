import type { ComponentProps, ReactNode } from "react";
import type { SignIn } from "@clerk/nextjs";
import PublicLinks from "./public-links";
import styles from "./auth-page.module.css";
import AuthProvider from "./auth-provider";
import { identityKind } from "../src/identity.ts";

// Matches the homepage palette in homepage.module.css.
export const authAppearance = {
  variables: {
    colorPrimary: "#f7f8fb",
    colorPrimaryForeground: "#101a2c",
    colorForeground: "#f7f8fb",
    colorMutedForeground: "#cbd4e3",
    colorBackground: "#101a2c",
    colorInput: "#16223a",
    colorInputForeground: "#f7f8fb",
    colorNeutral: "#f7f8fb",
    colorBorder: "#ffffff30",
    colorRing: "#f7f8fb",
    colorDanger: "#f2a7a7",
    fontFamily:
      '"SF Pro Text", -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif',
    fontSize: "13px",
    fontWeight: { normal: 400, medium: 500, semibold: 500, bold: 500 },
    borderRadius: "9px",
  },
  elements: {
    rootBox: { width: "100%" },
    cardBox: {
      width: "100%",
      border: "1px solid #ffffff30",
      borderRadius: "18px",
      boxShadow: "0 12px 32px #00000026",
    },
    headerTitle: { fontSize: "24px", fontWeight: 400 },
  },
} satisfies ComponentProps<typeof SignIn>["appearance"];

export default function AuthPage({ children }: { children: ReactNode }) {
  return (
    <AuthProvider>
      <main className={styles.page} data-mode="dark">
        <a className={styles.logo} href="/" aria-label="Lux home">
          <img src="/logo.png" alt="" width={40} height={40} />
          Lux
        </a>
        <div className={styles.content}>
          {children}
          {/* The hosted service's pricing and policies do not apply to a self-hosted server. */}
          {identityKind() === "password" ? null : (
            <div className={styles.informationFooter}>
              <PublicLinks />
            </div>
          )}
        </div>
      </main>
    </AuthProvider>
  );
}
