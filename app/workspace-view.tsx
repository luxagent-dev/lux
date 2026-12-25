"use client";

import { Dashboard, WorkspaceLoading } from "../web/app.tsx";
import { useAccountSession } from "./account-session";
import "@cloudflare/kumo/styles/standalone";
import "../web/workspace.css";
import type { State } from "../web/model";
import { forgetSearches } from "../web/recent-searches.ts";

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
    "accountAction" | "accountEmail" | "signOut"
  >,
) {
  const { email, signOut: endSession } = useAccountSession();
  // The next person at this browser must not see what was searched for.
  const signOut = () => {
    forgetSearches();
    endSession();
  };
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
