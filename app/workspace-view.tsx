"use client";

import { recordAddress } from "./record-address";
import { bindWorkspace } from "../web/workspace-api.ts";
import { installPage } from "../web/address.ts";
import type { OpenPage } from "../src/open-page.ts";
import { useInsertionEffect, useRef, useState } from "react";
import { unstable_rethrow } from "next/navigation";
import { Dialog } from "@cloudflare/kumo/components/dialog";
import { Button } from "../web/arc/button.tsx";
import { DialogFrame } from "../web/dialog/dialog.tsx";
import { Dashboard, WorkspaceLoading } from "../web/app.tsx";
import { useAccountSession } from "./account-session";
import "@cloudflare/kumo/styles/standalone";
import "../web/workspace.css";
import type { State } from "../web/model";

export default function WorkspaceView({
  opened,
  selectedOwner,
  selectedSlug,
  projectNumbers,
  initialState,
  initialError,
}: {
  selectedOwner?: string;
  selectedSlug?: string;
  projectNumbers?: Record<string, string>;
  opened?: OpenPage & { requested: string };
  initialState?: State;
  initialError?: string;
}) {
  useInsertionEffect(
    () => bindWorkspace(selectedOwner, selectedSlug),
    [selectedOwner, selectedSlug],
  );
  useInsertionEffect(
    () => (opened ? installPage(opened) : undefined),
    [opened],
  );
  return (
    <SignedInDashboard
      resolveAddress={recordAddress}
      selectedOwner={selectedOwner}
      selectedSlug={selectedSlug}
      projectNumbers={projectNumbers}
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
  const [notice, setNotice] = useState<"slow" | "failed">();
  const signOut = async () => {
    if (signingOut.current) return setNotice("slow");
    // The provider owns navigation until the dashboard unmounts. A request
    // already in flight may lose its session before that happens.
    signingOut.current = true;
    setNotice(undefined);
    // A slow logout can still succeed. Keep its navigation and offer
    // another attempt only when the provider has actually rejected it.
    const timeout = window.setTimeout(() => setNotice("slow"), 10_000);
    try {
      await account.signOut();
      setNotice(undefined);
    } catch (error) {
      // A self-hosted server action redirects on success.
      unstable_rethrow(error);
      signingOut.current = false;
      setNotice("failed");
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
      {notice && (
        <Dialog.Root
          open
          onOpenChange={(open) => !open && setNotice(undefined)}
        >
          <DialogFrame
            id="logout-notice"
            title={
              notice === "slow"
                ? "Logging out is taking longer than usual"
                : "Could not log out"
            }
            onClose={() => setNotice(undefined)}
            footer={
              notice === "slow" ? (
                <Button onClick={() => window.location.reload()}>
                  Reload page
                </Button>
              ) : (
                <Button onClick={signOut}>Try again</Button>
              )
            }
          />
        </Dialog.Root>
      )}
    </>
  );
}

// Streams first, while the server reads workspace data. Needs no session.
export { WorkspaceLoading };
