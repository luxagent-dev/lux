import { Suspense } from "react";
import { cookies } from "next/headers";
import { sessionRequest } from "../src/customer-requests";
import AuthProvider from "./auth-provider";
import { currentIdentity } from "./identity";
import Workspace, { WorkspaceLoading } from "./workspace";
import type { State } from "../web/model";

// Sends the workspace frame at once, then the workspace when its data is read.
export default function WorkspacePage() {
  return (
    <AuthProvider>
      <Suspense fallback={<WorkspaceLoading />}>
        <SignedInWorkspace />
      </Suspense>
    </AuthProvider>
  );
}

// Server-renders the signed-in workspace.
async function SignedInWorkspace() {
  const identity = await currentIdentity();
  if (!identity) throw new Error("A signed-in user is required.");
  const { hostedAPI, failure } = await import("../src/hosted-api");
  let initialState: State | undefined;
  let initialError: string | undefined;
  const origin = process.env.APP_ORIGIN || "http://localhost";
  const { owner } = identity;
  const selectedWorkspace = (await cookies()).get("lux_workspace")?.value;
  const headers = selectedWorkspace
    ? { "x-lux-workspace": selectedWorkspace }
    : undefined;
  const execute = (request: Request) =>
    sessionRequest(
      request,
      owner,
      (buffered, store) => hostedAPI(buffered, owner, undefined, store),
      identity.sessionId,
    );
  try {
    const response = await execute(
      new Request(new URL("/api/state", origin), { headers }),
    );
    if (response.ok) initialState = (await response.json()) as State;
    else initialError = (await response.json()).error;
  } catch (cause) {
    initialError = (await failure(cause).json()).error;
  }
  return <Workspace initialState={initialState} initialError={initialError} />;
}
