import { SignIn } from "@clerk/nextjs";
import AuthPage, { authAppearance } from "../../auth-page";
import { authUrl, safeAuthRedirect } from "../../auth-redirect";

export const metadata = { title: "Sign in to Lux" };

export default async function Page({
  searchParams,
}: {
  searchParams: Promise<{ redirect_url?: string | string[] }>;
}) {
  const redirectUrl = safeAuthRedirect((await searchParams).redirect_url);
  return (
    <AuthPage>
      <SignIn
        appearance={authAppearance}
        forceRedirectUrl={redirectUrl}
        signUpForceRedirectUrl={redirectUrl}
        signUpUrl={authUrl("/sign-up", redirectUrl)}
      />
    </AuthPage>
  );
}
