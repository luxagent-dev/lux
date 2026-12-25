import { ClerkFailed, ClerkLoading, SignUp } from "@clerk/nextjs";
import { identityKind } from "../../../src/identity.ts";
import { AuthCardFailed, AuthCardPending } from "../../auth-card";
import AuthPage, { authAppearance } from "../../auth-page";
import { look } from "../../homepage/account-look.ts";
import { authUrl, safeAuthRedirect } from "../../auth-redirect";
import LocalAuthForm from "../../local-auth-form";
import {
  createInvitedAccount,
  sendInvitedAccountCode,
} from "../../local-session";
import { pageSso, SsoChoice, SsoOnlyCard } from "../../sso-sign-in";

export const metadata = { title: "Create a Lux account" };

// A self-hosted server makes accounts only for invited addresses.
async function InvitedAccount({
  redirectUrl,
  signIn,
  codeSent,
}: {
  redirectUrl: string;
  signIn: string;
  codeSent: boolean;
}) {
  const { invitationInPath, ownerMustInvite, pendingInvitation } =
    await import("../../../src/local-accounts.ts");
  const link = invitationInPath(redirectUrl);
  const invitation = link && (await pendingInvitation(link.link, link.token));
  if (!invitation)
    return (
      <div>
        <h1 className={look.title}>Create a Lux account</h1>
        <p className={look.note}>
          {link
            ? "This invitation has expired or was cancelled. Ask for a new link."
            : "To make an account, open the invitation link you were sent."}
        </p>
        <p className={look.note}>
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
  if (sso && (sso.required || !invitation.proof))
    return (
      <SsoOnlyCard
        title="Create your account"
        subtitle={`To join ${invitation.joining} as ${invitation.email}`}
        name={sso.name}
        redirectUrl={redirectUrl}
        footer={signInLink}
      />
    );
  if (!invitation.proof)
    return (
      <div>
        <h1 className={look.title}>Create a Lux account</h1>
        <p className={look.note}>{ownerMustInvite}</p>
        <p className={look.note}>{signInLink}</p>
      </div>
    );
  const needsCode = invitation.proof === "code";
  const sendCode = needsCode && !codeSent;
  return (
    <LocalAuthForm
      key={sendCode ? "send-code" : "create-account"}
      title="Create your account"
      subtitle={
        needsCode && codeSent
          ? `We emailed you a code to join ${invitation.joining}.`
          : `To join ${invitation.joining}`
      }
      lead={
        sso ? (
          <SsoChoice name={sso.name} redirectUrl={redirectUrl} />
        ) : undefined
      }
      action={sendCode ? sendInvitedAccountCode : createInvitedAccount}
      submit={sendCode ? "Email me a code" : "Create account"}
      pending={sendCode ? "Sending code…" : "Creating account…"}
      hidden={{ redirect_url: redirectUrl }}
      fields={[
        {
          label: "Email",
          name: "email",
          type: "email",
          autoComplete: "email",
          value: invitation.email,
        },
        ...(needsCode && codeSent
          ? [
              {
                label: "Code from your email",
                name: "code",
                type: "text" as const,
                autoComplete: "one-time-code",
              },
            ]
          : []),
        ...(sendCode
          ? []
          : [
              {
                label: "Password",
                name: "password",
                type: "password" as const,
                autoComplete: "new-password",
              },
            ]),
      ]}
      footer={
        needsCode && codeSent ? (
          <>
            <a href={authUrl("/sign-up", redirectUrl)}>Send a new code</a>
            <br />
            {signInLink}
          </>
        ) : (
          signInLink
        )
      }
    />
  );
}

export default async function Page({
  searchParams,
}: {
  searchParams: Promise<{ redirect_url?: string | string[]; verify?: string }>;
}) {
  const params = await searchParams;
  const redirectUrl = safeAuthRedirect(params.redirect_url);
  const switchUrl = authUrl("/sign-in", redirectUrl);
  if (identityKind() === "local")
    return (
      <AuthPage>
        <InvitedAccount
          redirectUrl={redirectUrl}
          signIn={switchUrl}
          codeSent={params.verify === "1"}
        />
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
