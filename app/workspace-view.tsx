"use client";

import { Suspense, useCallback, useEffect, useState } from "react";
import { useClerk } from "@clerk/nextjs";
import { Dashboard } from "../web/app.tsx";
import AuthProvider from "./auth-provider";
import "@cloudflare/kumo/styles/standalone";
import type { State } from "../web/model";
import type { BugFeedResult } from "../web/bug-feed.tsx";

type SignOut = () => Promise<void>;

export default function WorkspaceView({
  initialState,
  initialError,
  initialFeed,
}: {
  initialState?: State;
  initialError?: string;
  initialFeed?: BugFeedResult;
}) {
  const [signOut, setSignOut] = useState<SignOut | null>(null);
  const ready = useCallback((action: SignOut | null) => {
    setSignOut(() => action);
  }, []);
  return (
    <>
      <Dashboard
        initialState={initialState}
        initialError={initialError}
        initialFeed={initialFeed}
        accountAction={
          <button
            className="account-action"
            disabled={!signOut}
            onClick={() => void signOut?.()}
          >
            Sign out
          </button>
        }
      />
      <Suspense fallback={null}>
        <AuthProvider>
          <AccountSession onReady={ready} />
        </AuthProvider>
      </Suspense>
    </>
  );
}

function AccountSession({
  onReady,
}: {
  onReady: (action: SignOut | null) => void;
}) {
  const clerk = useClerk();
  useEffect(() => {
    onReady(clerk.loaded ? () => clerk.signOut({ redirectUrl: "/" }) : null);
    return () => onReady(null);
  }, [clerk.loaded, clerk.signOut, onReady]);
  return null;
}
