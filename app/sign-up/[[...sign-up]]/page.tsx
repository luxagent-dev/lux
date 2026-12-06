import { ClerkFailed, ClerkLoading, SignUp } from "@clerk/nextjs";
import { AuthCardFailed, AuthCardPending } from "../../auth-card";
import AuthPage, { authAppearance } from "../../auth-page";
import { authUrl, safeAuthRedirect } from "../../auth-redirect";

export const metadata = { title: "Create a Lux account" };

export default async function Page({
  searchParams,
}: {
  searchParams: Promise<{ redirect_url?: string | string[] }>;
}) {
  const redirectUrl = safeAuthRedirect((await searchParams).redirect_url);
  const switchUrl = authUrl("/sign-in", redirectUrl);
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
