import { notFound } from "next/navigation";
import { identityKind } from "../../src/identity.ts";
import AuthPage from "../auth-page";
import styles from "../auth-page.module.css";
import LocalAuthForm from "../local-auth-form";
import { resetPasswordWithLink } from "../local-session";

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
  const reset = typeof token === "string" ? await pendingReset(token) : null;
  return (
    <AuthPage>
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
        <div className={styles.localCard}>
          <h1 className={styles.cardTitle}>Choose a new password</h1>
          <p className={styles.localFooter}>
            This reset link has expired or was already used. Ask the server
            owner for a new one.
          </p>
          <p className={styles.localFooter}>
            <a href="/sign-in">Sign in</a>
          </p>
        </div>
      )}
    </AuthPage>
  );
}
