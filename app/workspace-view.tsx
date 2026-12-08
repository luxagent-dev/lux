"use client";

import { Dashboard, WorkspaceLoading } from "../web/app.tsx";
import AuthProvider from "./auth-provider";
import { useAccountSession } from "./account-session";
import "@cloudflare/kumo/styles/standalone";
import "../web/workspace.css";
import type { State } from "../web/model";
import type { BugFeedResult } from "../web/bug-feed.tsx";

export default function WorkspaceView({
  initialState,
  initialError,
  initialFeed,
}: {
  initialState?: State;
  initialError?: string;
  initialFeed?: BugFeedResult;
}) {
  return (
    <AuthProvider>
      <SignedInDashboard
        initialState={initialState}
        initialError={initialError}
        initialFeed={initialFeed}
      />
    </AuthProvider>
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
          Sign out
        </button>
      }
    />
  );
}

// Streams first, while the server reads workspace data. Needs no session.
export { WorkspaceLoading };
