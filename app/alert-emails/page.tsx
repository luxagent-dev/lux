import AuthPage from "../auth-page";
import { Alert } from "../../web/arc/alert.tsx";
import { Button } from "../../web/arc/button.tsx";
import { look } from "../homepage/account-look.ts";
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
      className={look.action}
      method="post"
      action={`/api/alert-emails?token=${encodeURIComponent(token)}&action=${action}`}
    >
      <Button
        variant={secondary ? "secondary" : "primary"}
        type="submit"
        className={secondary ? look.quiet : look.strong}
      >
        {label}
      </Button>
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
  const title = !link
    ? "This link no longer works"
    : {
        pending: "Get bugs by email?",
        expired: "This link expired",
        confirmed: "You get bugs by email",
        unsubscribed: "You won’t get bug alerts",
      }[link.state];
  return (
    <AuthPage>
      <div>
        <h1 className={look.title}>{title}</h1>
        {link ? <p className={look.note}>{link.email}</p> : null}
        {link?.state === "expired" ? (
          <p className={look.note}>
            Ask the person who added you to send a new one.
          </p>
        ) : null}
        {full && link?.state === "unsubscribed" ? (
          <Alert
            tone="danger"
            className={look.noteError}
            title="This Lux account already emails the most people it can. Ask the person who added you to remove someone."
          />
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
