import { ClerkFailed, ClerkLoading, SignUp } from "@clerk/nextjs";
import { identityKind } from "../../../src/identity.ts";
import { AuthCardFailed, AuthCardPending } from "../../auth-card";
import AuthPage, { authAppearance } from "../../auth-page";
import styles from "../../auth-page.module.css";
import { authUrl, safeAuthRedirect } from "../../auth-redirect";
import LocalAuthForm from "../../local-auth-form";
import { createInvitedAccount } from "../../local-session";
import { pageSso, SsoChoice, SsoOnlyCard } from "../../sso-sign-in";

export const metadata = { title: "Create a Lux account" };

// A self-hosted server makes accounts only for invited addresses.
async function InvitedAccount({
  redirectUrl,
  signIn,
}: {
  redirectUrl: string;
  signIn: string;
}) {
  const { invitationInPath, pendingInvitation } =
    await import("../../../src/local-accounts.ts");
  const link = invitationInPath(redirectUrl);
  const invitation = link && (await pendingInvitation(link.link, link.token));
  if (!invitation)
    return (
      <div className={styles.localCard}>
        <h1 className={styles.cardTitle}>Create a Lux account</h1>
        <p className={styles.localFooter}>
          {link
            ? "This invitation has expired or was cancelled. Ask for a new link."
            : "To make an account, open the invitation link you were sent."}
        </p>
        <p className={styles.localFooter}>
          Already have an account? <a href={signIn}>Sign in</a>
        </p>
      </div>
    );
  const signInLink = (
    <>
      Already have an account? <a href={signIn}>Sign in</a>
    </>
  );
  const sso = await pageSso();
  // The identity provider vouches for the invited address instead of a
  // password.
  if (sso?.required)
    return (
      <SsoOnlyCard
        title="Create your account"
        subtitle={`To join ${invitation.joining} as ${invitation.email}`}
        name={sso.name}
        redirectUrl={redirectUrl}
        footer={signInLink}
      />
    );
  return (
    <LocalAuthForm
      title="Create your account"
      subtitle={`To join ${invitation.joining}`}
      lead={
        sso ? (
          <SsoChoice name={sso.name} redirectUrl={redirectUrl} />
        ) : undefined
      }
      action={createInvitedAccount}
      submit="Create account"
      pending="Creating account…"
      hidden={{ redirect_url: redirectUrl }}
      fields={[
        {
          label: "Email",
          name: "email",
          type: "email",
          autoComplete: "email",
          value: invitation.email,
        },
        {
          label: "Password",
          name: "password",
          type: "password",
          autoComplete: "new-password",
        },
      ]}
      footer={signInLink}
    />
  );
}

export default async function Page({
  searchParams,
}: {
  searchParams: Promise<{ redirect_url?: string | string[] }>;
}) {
  const redirectUrl = safeAuthRedirect((await searchParams).redirect_url);
  const switchUrl = authUrl("/sign-in", redirectUrl);
  if (identityKind() === "local")
    return (
      <AuthPage>
        <InvitedAccount redirectUrl={redirectUrl} signIn={switchUrl} />
      </AuthPage>
    );
  return (
    <AuthPage>
      <ClerkLoading>
        <AuthCardPending flow="sign-up" switchUrl={switchUrl} />
      </ClerkLoading>
      <ClerkFailed>
        <AuthCardFailed flow="sign-up" switchUrl={switchUrl} />
      </ClerkFailed>
      <SignUp
        appearance={authAppearance}
        forceRedirectUrl={redirectUrl}
        signInUrl={switchUrl}
      />
    </AuthPage>
  );
}
