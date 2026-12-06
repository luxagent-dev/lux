"use client";

import { SignOutButton, useClerk, useUser } from "@clerk/nextjs";
import { Dashboard, WorkspaceLoading } from "../web/app.tsx";
import AuthProvider from "./auth-provider";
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

// Clerk hooks need the provider above them.
function SignedInDashboard(
  props: Omit<
    Parameters<typeof Dashboard>[0],
    "accountAction" | "accountEmail" | "signOut"
  >,
) {
  const { user } = useUser();
  const { signOut } = useClerk();
  return (
    <Dashboard
      {...props}
      accountEmail={user?.primaryEmailAddress?.emailAddress}
      signOut={() => void signOut()}
      accountAction={
        <SignOutButton>
          {/* design-system: native button: Clerk SignOutButton needs a plain child element. */}
          <button className="account-action">Sign out</button>
        </SignOutButton>
      }
    />
  );
}

// Streams first, while the server reads workspace data. Needs no session.
export { WorkspaceLoading };
