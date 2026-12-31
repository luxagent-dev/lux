import { SignIn } from "@clerk/nextjs";
import { identityKind } from "../../../src/identity.ts";
import { AuthCard } from "../../auth-card";
import AuthPage, { authAppearance } from "../../auth-page";
import { Alert } from "../../homepage/arc/alert.tsx";
import { look } from "../../homepage/account-look.ts";
import {
  authUrl,
  safeAuthRedirect,
  SESSION_ENDED_REASON,
} from "../../auth-redirect";
import LocalAuthForm, { LocalAuthLink } from "../../local-auth-form";
import { signInWithEmail } from "../../local-session";
import {
  pageSso,
  SsoChoice,
  SsoFailureNotice,
  SsoOnlyCard,
} from "../../sso-sign-in";

// An invitation link signs a new person up, so offer account creation.
async function invitationInPath(path: string) {
  const local = await import("../../../src/local-accounts.ts");
  return local.invitationInPath(path);
}

export const metadata = { title: "Sign in to Lux" };

export default async function Page({
  searchParams,
}: {
  searchParams: Promise<{
    redirect_url?: string | string[];
    reason?: string | string[];
    sso_error?: string | string[];
    password?: string | string[];
  }>;
}) {
  const params = await searchParams;
  const redirectUrl = safeAuthRedirect(params.redirect_url);
  const switchUrl = authUrl("/sign-up", redirectUrl);
  const ended =
    params.reason === SESSION_ENDED_REASON ? (
      <Alert
        tone="info"
        className={look.notice}
        titleClassName={look.noticeTitle}
        title="Your session ended"
      />
    ) : null;
  if (identityKind() === "local") {
    const sso = await pageSso();
    const failure = <SsoFailureNotice reason={params.sso_error} />;
    // With passwords off, only the server owner uses the password form.
    if (sso?.required && params.password !== "owner")
      return (
        <AuthPage>
          {ended}
          {failure}
          <SsoOnlyCard
            title="Sign in to Lux"
            name={sso.name}
            redirectUrl={redirectUrl}
            footer={
              <>
                Server owner?{" "}
                <LocalAuthLink redirectUrl={redirectUrl} owner>
                  Sign in with a password
                </LocalAuthLink>
              </>
            }
          />
        </AuthPage>
      );
    return (
      <AuthPage>
        {ended}
        {failure}
        <LocalAuthForm
          title="Sign in to Lux"
          action={signInWithEmail}
          submit="Sign in"
          pending="Signing in…"
          hidden={{ redirect_url: redirectUrl }}
          lead={
            sso && !sso.required ? (
              <SsoChoice name={sso.name} redirectUrl={redirectUrl} />
            ) : undefined
          }
          fields={[
            {
              label: "Email",
              name: "email",
              type: "email",
              autoComplete: "email",
            },
            {
              label: "Password",
              name: "password",
              type: "password",
              autoComplete: "current-password",
            },
          ]}
          footer={
            sso?.required ? (
              <>
                Not the server owner?{" "}
                <LocalAuthLink redirectUrl={redirectUrl}>
                  Continue with {sso.name}
                </LocalAuthLink>
              </>
            ) : (await invitationInPath(redirectUrl)) ? (
              <>
                New to this server? <a href={switchUrl}>Create an account</a>
              </>
            ) : (
              "Forgot your password? Ask the server owner for a reset link."
            )
          }
        />
      </AuthPage>
    );
  }
  return (
    <AuthPage hostedFlow="sign-in" redirectUrl={redirectUrl}>
      {ended}
      <AuthCard flow="sign-in" switchUrl={switchUrl}>
        <SignIn
          appearance={authAppearance}
          forceRedirectUrl={redirectUrl}
          signUpForceRedirectUrl={redirectUrl}
          signUpUrl={switchUrl}
        />
      </AuthCard>
    </AuthPage>
  );
}
