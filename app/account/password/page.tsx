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
  const { OWNER_ID } = await import("../../../src/local-accounts.ts");
  return (
    <AuthPage>
      {personId === OWNER_ID ? (
        <div className={styles.localCard}>
          <h1 className={styles.cardTitle}>Change password</h1>
          <p className={styles.localFooter}>
            Your password is the LUX_OWNER_PASSWORD server setting. Change it
            there and restart the server.
          </p>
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
