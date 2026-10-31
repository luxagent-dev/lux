"use client";

import { SignOutButton } from "@clerk/nextjs";
import { Dashboard } from "../web/app.tsx";
import AuthProvider from "./auth-provider";
import "@cloudflare/kumo/styles/standalone";
import type { State } from "../web/model";

export default function WorkspaceView({
  initialState,
  initialError,
}: {
  initialState?: State;
  initialError?: string;
}) {
  return (
    <AuthProvider>
      <Dashboard
        initialState={initialState}
        initialError={initialError}
        accountAction={
          <SignOutButton>
            <button className="account-action">Sign out</button>
          </SignOutButton>
        }
      />
    </AuthProvider>
  );
}
