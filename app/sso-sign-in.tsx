import type { ReactNode } from "react";
import styles from "./auth-page.module.css";
import { authUrl } from "./auth-redirect";

// Single sign-on on a self-hosted server's sign-in and account pages.

// This server's identity provider, or undefined without single sign-on.
export async function pageSso() {
  const { ssoSettings } = await import("../src/local-sso.ts");
  const settings = ssoSettings();
  return settings && { name: settings.name, required: settings.required };
}

export function SsoButton({
  name,
  redirectUrl,
}: {
  name: string;
  redirectUrl: string;
}) {
  return (
    <a className={styles.ssoButton} href={authUrl("/sso/start", redirectUrl)}>
      Continue with {name}
    </a>
  );
}

// The button, then a divider before the password form.
export function SsoChoice(props: { name: string; redirectUrl: string }) {
  return (
    <>
      <SsoButton {...props} />
      <p className={styles.localDivider}>or</p>
    </>
  );
}

// Why the last single sign-on attempt failed, from the sign-in address.
export async function SsoFailureNotice({
  reason,
}: {
  reason: string | string[] | undefined;
}) {
  const { SSO_FAILURES } = await import("../src/local-sso.ts");
  const message =
    typeof reason === "string" && Object.hasOwn(SSO_FAILURES, reason)
      ? SSO_FAILURES[reason as keyof typeof SSO_FAILURES]
      : undefined;
  if (!message) return null;
  return (
    <div className={styles.notice} role="alert">
      <p className={styles.noticeTitle}>Couldn't sign you in</p>
      <p>{message}</p>
    </div>
  );
}

// A card with only the single sign-on button, for servers where passwords
// are off.
export function SsoOnlyCard({
  title,
  subtitle,
  name,
  redirectUrl,
  footer,
}: {
  title: string;
  subtitle?: string;
  name: string;
  redirectUrl: string;
  footer: ReactNode;
}) {
  return (
    <div className={styles.localCard}>
      <div>
        <h1 className={styles.cardTitle}>{title}</h1>
        {subtitle ? <p className={styles.cardSubtitle}>{subtitle}</p> : null}
      </div>
      <SsoButton name={name} redirectUrl={redirectUrl} />
      <p className={styles.localFooter}>{footer}</p>
    </div>
  );
}
