import AuthPage from "../auth-page";
import styles from "../auth-page.module.css";
import { readRecipientLink } from "../../src/alert-recipients";

export const metadata = {
  title: "Bug alerts from Lux",
  robots: { index: false },
};
export const dynamic = "force-dynamic";

function Choice({
  token,
  action,
  label,
  secondary,
}: {
  token: string;
  action: "confirm" | "unsubscribe";
  label: string;
  secondary?: boolean;
}) {
  return (
    <form
      method="post"
      action={`/api/alert-emails?token=${encodeURIComponent(token)}&action=${action}`}
    >
      {/* design-system: native button: matches the sign-in buttons on this public page and works without scripts. */}
      <button
        type="submit"
        className={secondary ? styles.ssoButton : styles.localSubmit}
      >
        {label}
      </button>
    </form>
  );
}

// Opened from a confirmation email or an alert. Reading the page changes
// nothing, because mail scanners open links.
export default async function Page({
  searchParams,
}: {
  searchParams: Promise<{
    token?: string | string[];
    full?: string | string[];
  }>;
}) {
  const { token: value, full } = await searchParams;
  const token = typeof value === "string" ? value : "";
  const link = await readRecipientLink(token);
  const bugs = link?.includeSuspected ? "bug reports" : "confirmed bugs";
  const title = !link
    ? "This link no longer works"
    : {
        pending: `Get ${bugs} by email?`,
        expired: "This link expired",
        confirmed: `You get ${bugs} by email`,
        unsubscribed: "You won’t get bug alerts",
      }[link.state];
  return (
    <AuthPage>
      <div className={styles.localCard}>
        <h1 className={styles.cardTitle}>{title}</h1>
        {link ? <p className={styles.localFooter}>{link.email}</p> : null}
        {link?.state === "expired" ? (
          <p className={styles.localFooter}>
            Ask the person who added you to send a new one.
          </p>
        ) : null}
        {full && link?.state === "unsubscribed" ? (
          <p className={styles.localError} role="alert">
            This Lux account already emails the most people it can. Ask the
            person who added you to remove someone.
          </p>
        ) : null}
        {link?.state === "pending" ? (
          <>
            <Choice token={token} action="confirm" label="Get alerts" />
            <Choice
              token={token}
              action="unsubscribe"
              label="No thanks"
              secondary
            />
          </>
        ) : null}
        {link?.state === "confirmed" ? (
          <Choice token={token} action="unsubscribe" label="Unsubscribe" />
        ) : null}
        {link?.state === "unsubscribed" ? (
          <Choice
            token={token}
            action="confirm"
            label="Subscribe again"
            secondary
          />
        ) : null}
      </div>
    </AuthPage>
  );
}
