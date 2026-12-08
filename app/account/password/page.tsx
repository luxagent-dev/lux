import { notFound } from "next/navigation";
import { identityKind } from "../../../src/identity.ts";
import AuthPage from "../../auth-page";
import styles from "../../auth-page.module.css";
import { requireIdentity } from "../../identity";
import ChangePassword from "./change-password";

export const metadata = { title: "Change password" };
export const dynamic = "force-dynamic";

export default async function Page() {
  if (identityKind() !== "local") notFound();
  const { personId } = await requireIdentity("/account/password");
  const { OWNER_ID, passwordSignIn } =
    await import("../../../src/local-accounts.ts");
  const { ssoSettings } = await import("../../../src/local-sso.ts");
  // Why this person has no Lux password to change, if they don't.
  const note =
    personId === OWNER_ID
      ? "Your password is the LUX_OWNER_PASSWORD server setting. Change it there and restart the server."
      : (await passwordSignIn(personId))
        ? undefined
        : `You sign in with ${ssoSettings()?.name ?? "single sign-on"}, so there's no Lux password to change.`;
  return (
    <AuthPage>
      {note ? (
        <div className={styles.localCard}>
          <h1 className={styles.cardTitle}>Change password</h1>
          <p className={styles.localFooter}>{note}</p>
          <p className={styles.localFooter}>
            <a href="/">Back to Lux</a>
          </p>
        </div>
      ) : (
        <ChangePassword />
      )}
    </AuthPage>
  );
}
