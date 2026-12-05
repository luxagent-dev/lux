import { SignIn } from "@clerk/nextjs";
import AuthPage, { authAppearance } from "../../auth-page";
import styles from "../../auth-page.module.css";
import {
  authUrl,
  safeAuthRedirect,
  SESSION_ENDED_REASON,
} from "../../auth-redirect";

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
  return (
    <AuthPage>
      {params.reason === SESSION_ENDED_REASON ? (
        <div className={styles.notice} role="status">
          <p className={styles.noticeTitle}>Your session ended</p>
          <p>Sign in again to go back to where you were.</p>
        </div>
      ) : null}
      <SignIn
        appearance={authAppearance}
        forceRedirectUrl={redirectUrl}
        signUpForceRedirectUrl={redirectUrl}
        signUpUrl={authUrl("/sign-up", redirectUrl)}
      />
    </AuthPage>
  );
}
