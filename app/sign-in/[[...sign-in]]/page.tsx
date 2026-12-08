import { ClerkFailed, ClerkLoading, SignIn } from "@clerk/nextjs";
import { identityKind } from "../../../src/identity.ts";
import { AuthCardFailed, AuthCardPending } from "../../auth-card";
import AuthPage, { authAppearance } from "../../auth-page";
import styles from "../../auth-page.module.css";
import {
  authUrl,
  safeAuthRedirect,
  SESSION_ENDED_REASON,
} from "../../auth-redirect";
import PasswordSignIn from "../../password-sign-in";

export const metadata = { title: "Sign in to Lux" };

export default async function Page({
  searchParams,
}: {
  searchParams: Promise<{
    redirect_url?: string | string[];
    reason?: string | string[];
  }>;
}) {
  const params = await searchParams;
  const redirectUrl = safeAuthRedirect(params.redirect_url);
  const switchUrl = authUrl("/sign-up", redirectUrl);
  const ended =
    params.reason === SESSION_ENDED_REASON ? (
      <div className={styles.notice} role="status">
        <p className={styles.noticeTitle}>Your session ended</p>
        <p>Sign in again to go back to where you were.</p>
      </div>
    ) : null;
  if (identityKind() === "password")
    return (
      <AuthPage>
        {ended}
        <PasswordSignIn redirectUrl={redirectUrl} />
      </AuthPage>
    );
  return (
    <AuthPage>
      {ended}
      <ClerkLoading>
        <AuthCardPending flow="sign-in" switchUrl={switchUrl} />
      </ClerkLoading>
      <ClerkFailed>
        <AuthCardFailed flow="sign-in" switchUrl={switchUrl} />
      </ClerkFailed>
      <SignIn
        appearance={authAppearance}
        forceRedirectUrl={redirectUrl}
        signUpForceRedirectUrl={redirectUrl}
        signUpUrl={switchUrl}
      />
    </AuthPage>
  );
}
