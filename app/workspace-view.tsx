"use client";

import { SignOutButton } from "@clerk/nextjs";
import { Dashboard } from "../web/app.tsx";
import AuthProvider from "./auth-provider";
import "@cloudflare/kumo/styles/standalone";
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
      <Dashboard
        initialState={initialState}
        initialError={initialError}
        initialFeed={initialFeed}
        accountAction={
          <SignOutButton>
            {/* design-system: native button: Clerk SignOutButton needs a plain child element. */}
            <button className="account-action">Sign out</button>
          </SignOutButton>
        }
      />
    </AuthProvider>
  );
}
