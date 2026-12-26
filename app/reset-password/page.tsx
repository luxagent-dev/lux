import { notFound } from "next/navigation";
import { identityKind } from "../../src/identity.ts";
import AuthPage from "../auth-page";
import { look } from "../homepage/account-look.ts";
import LocalAuthForm from "../local-auth-form";
import { resetPasswordWithLink } from "../local-session";
import { pageSso } from "../sso-sign-in";

import { ResetView } from "./reset-view";

export const metadata = { title: "Choose a new password" };
export const dynamic = "force-dynamic";

// Opened from a reset link the server owner made on a self-hosted server.
export default async function Page({
  searchParams,
}: {
  searchParams: Promise<{ token?: string | string[] }>;
}) {
  if (identityKind() !== "local") notFound();
  const { token } = await searchParams;
  const { pendingReset } = await import("../../src/local-accounts.ts");
  const sso = await pageSso();
  const reset =
    !sso?.required && typeof token === "string"
      ? await pendingReset(token)
      : null;
  return (
    <AuthPage>
      <ResetView>
        {reset && typeof token === "string" ? (
          <LocalAuthForm
            title="Choose a new password"
            action={resetPasswordWithLink}
            submit="Save password"
            pending="Saving…"
            hidden={{ token }}
            fields={[
              {
                label: "Email",
                name: "email",
                type: "email",
                autoComplete: "username",
                value: reset.email,
              },
              {
                label: "New password",
                name: "password",
                type: "password",
                autoComplete: "new-password",
              },
            ]}
          />
        ) : (
          <div>
            <h1 className={look.title}>Choose a new password</h1>
            <p className={look.note}>
              {sso?.required
                ? `Reset links are off. This server signs people in with ${sso.name}.`
                : "This reset link has expired or was already used. Ask the server owner for a new one."}
            </p>
            <p className={look.note}>
              <a href="/sign-in">Sign in</a>
            </p>
          </div>
        )}
      </ResetView>
    </AuthPage>
  );
}
