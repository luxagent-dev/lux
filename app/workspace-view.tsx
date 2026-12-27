"use client";

import { recordAddress } from "./record-address";
import { useInsertionEffect } from "react";
import { bindWorkspace } from "../web/workspace-api.ts";
import { installPage } from "../web/address.ts";
import type { OpenPage } from "../src/open-page.ts";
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
  useInsertionEffect(() => bindWorkspace(selectedOwner), [selectedOwner]);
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
    "accountAction" | "accountEmail" | "signOut"
  >,
) {
  const { email, signOut } = useAccountSession();
  return (
    <Dashboard
      {...props}
      accountEmail={email}
      signOut={signOut}
      accountAction={
        // design-system: native button: the account row's text action, styled by .account-action.
        <button className="account-action" onClick={signOut}>
          Log out
        </button>
      }
    />
  );
}

// Streams first, while the server reads workspace data. Needs no session.
export { WorkspaceLoading };
