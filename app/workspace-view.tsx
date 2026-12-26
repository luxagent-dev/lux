"use client";

import { useRef, useState } from "react";
import { unstable_rethrow } from "next/navigation";
import { Dialog } from "@cloudflare/kumo/components/dialog";
import { Button } from "../web/arc/button.tsx";
import { DialogFrame } from "../web/ui.tsx";
import { Dashboard, WorkspaceLoading } from "../web/app.tsx";
import { useAccountSession } from "./account-session";
import "@cloudflare/kumo/styles/standalone";
import "../web/workspace.css";
import type { State } from "../web/model";

export default function WorkspaceView({
  initialState,
  initialError,
}: {
  initialState?: State;
  initialError?: string;
}) {
  return (
    <SignedInDashboard
      initialState={initialState}
      initialError={initialError}
    />
  );
}

// The account session needs its provider above it.
function SignedInDashboard(
  props: Omit<
    Parameters<typeof Dashboard>[0],
    "accountAction" | "accountEmail" | "signOut" | "signingOut"
  >,
) {
  const account = useAccountSession();
  const signingOut = useRef(false);
  const [failed, setFailed] = useState(false);
  const signOut = async () => {
    if (signingOut.current) return;
    // The provider owns navigation until the dashboard unmounts. A request
    // already in flight may lose its session before that happens.
    signingOut.current = true;
    setFailed(false);
    let timeout: number | undefined;
    try {
      await Promise.race([
        account.signOut(),
        new Promise<never>((_, reject) => {
          timeout = window.setTimeout(
            () => reject(new Error("Logout timed out.")),
            10_000,
          );
        }),
      ]);
    } catch (error) {
      // A self-hosted server action redirects on success.
      unstable_rethrow(error);
      signingOut.current = false;
      setFailed(true);
    } finally {
      window.clearTimeout(timeout);
    }
  };
  return (
    <>
      <Dashboard
        {...props}
        accountEmail={account.email}
        signingOut={signingOut}
        signOut={signOut}
        accountAction={
          // design-system: native button: the account row's text action, styled by .account-action.
          <button className="account-action" onClick={signOut}>
            Log out
          </button>
        }
      />
      {failed && (
        <Dialog.Root open onOpenChange={setFailed}>
          <DialogFrame
            id="logout-failed"
            title="Could not log out"
            onClose={() => setFailed(false)}
            footer={<Button onClick={signOut}>Try again</Button>}
          />
        </Dialog.Root>
      )}
    </>
  );
}

// Streams first, while the server reads workspace data. Needs no session.
export { WorkspaceLoading };
