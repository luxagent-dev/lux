"use client";

import { useActionState } from "react";
import { look } from "./homepage/account-look.ts";
import { Alert } from "./homepage/arc/alert.tsx";
import { Button } from "./homepage/arc/button.tsx";
import { sendAnotherInvitedAccountCode } from "./local-session";

// Its own form, so sending a code leaves what the person typed in place.
export default function SendCodeForm({ redirectUrl }: { redirectUrl: string }) {
  const [result, run, pending] = useActionState(
    sendAnotherInvitedAccountCode,
    {},
  );
  return (
    <form action={run} className={look.action}>
      <input type="hidden" name="redirect_url" value={redirectUrl} />
      <Button className={look.quiet} type="submit" loading={pending}>
        {pending ? "Sending code…" : "Send a new code"}
      </Button>
      {pending ? null : result.error ? (
        <Alert tone="danger" className={look.noteError} title={result.error} />
      ) : result.done ? (
        <p role="status" className={look.note}>
          New code sent.
        </p>
      ) : null}
    </form>
  );
}
