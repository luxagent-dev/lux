import { ClerkFailed, ClerkLoading, SignUp } from "@clerk/nextjs";
import { redirect } from "next/navigation";
import { identityKind } from "../../../src/identity.ts";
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
  // A password server has one owner and no accounts to create.
  if (identityKind() === "password") redirect(switchUrl);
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
