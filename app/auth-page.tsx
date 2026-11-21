import type { ComponentProps, ReactNode } from "react";
import type { SignIn } from "@clerk/nextjs";
import PublicLinks from "./public-links";
import styles from "./auth-page.module.css";
import AuthProvider from "./auth-provider";

export const authAppearance = {
  variables: {
    colorPrimary: "#211b21",
    colorPrimaryForeground: "#ffffff",
    colorForeground: "#292129",
    colorMutedForeground: "#625862",
    colorBackground: "#fff4ee",
    colorInput: "#ffffff",
    colorInputForeground: "#292129",
    colorNeutral: "#292129",
    colorBorder: "#d8cccf",
    colorRing: "#292129",
    fontFamily: '-apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif',
    fontSize: "13px",
    fontWeight: { normal: 400, medium: 500, semibold: 500, bold: 500 },
    borderRadius: "10px",
  },
  elements: {
    rootBox: { width: "100%" },
    cardBox: { width: "100%", boxShadow: "none", border: "1px solid #d8cccf" },
    headerTitle: { fontSize: "24px", fontWeight: 500 },
  },
} satisfies ComponentProps<typeof SignIn>["appearance"];

export default function AuthPage({ children }: { children: ReactNode }) {
  return (
    <AuthProvider>
      <main className={styles.page}>
        <a className={styles.logo} href="/" aria-label="Lux home">
          <img src="/logo.png" alt="" width={40} height={40} />
          Lux
        </a>
        <div className={styles.content}>
          {children}
          <div className={styles.informationFooter}>
            <PublicLinks />
          </div>
        </div>
      </main>
    </AuthProvider>
  );
}
