import type { ReactNode } from "react";
import { Alert } from "../web/arc/alert.tsx";
import { LinkButton } from "../web/arc/button.tsx";
import { look } from "./homepage/account-look.ts";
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
    <LinkButton
      className={look.quiet}
      href={authUrl("/sso/start", redirectUrl)}
    >
      Continue with {name}
    </LinkButton>
  );
}

// The button, then a divider before the password form.
export function SsoChoice(props: { name: string; redirectUrl: string }) {
  return (
    <>
      <SsoButton {...props} />
      <p className={look.divider}>or</p>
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
    <Alert
      tone="danger"
      className={look.notice}
      titleClassName={look.noticeTitle}
      title="Couldn't sign you in"
    >
      {message}
    </Alert>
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
    <div>
      <h1 className={look.title}>{title}</h1>
      {subtitle ? <p className={look.subtitle}>{subtitle}</p> : null}
      <div className={look.message} />
      <SsoButton name={name} redirectUrl={redirectUrl} />
      <p className={look.footer}>{footer}</p>
    </div>
  );
}
