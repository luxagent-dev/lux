import { SignUp } from "@clerk/nextjs";
import AuthPage, { authAppearance } from "../../auth-page";
import { authUrl, safeAuthRedirect } from "../../auth-redirect";

export const metadata = { title: "Create a Lux account" };

export default async function Page({
  searchParams,
}: {
  searchParams: Promise<{ redirect_url?: string | string[] }>;
}) {
  const redirectUrl = safeAuthRedirect((await searchParams).redirect_url);
  return (
    <AuthPage>
      <SignUp
        appearance={authAppearance}
        forceRedirectUrl={redirectUrl}
        signInUrl={authUrl("/sign-in", redirectUrl)}
      />
    </AuthPage>
  );
}
