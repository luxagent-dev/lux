import { Suspense } from "react";
import { cookies } from "next/headers";
import { sessionRequest } from "../src/customer-requests";
import AuthProvider from "./auth-provider";
import { currentIdentity } from "./identity";
import Workspace, { WorkspaceLoading } from "./workspace";
import type { State } from "../web/model";
import type { BugFeedResult } from "../web/bug-feed.tsx";

// Sends the workspace frame at once, then the workspace when its data is read.
export default function WorkspacePage({ feed }: { feed: boolean }) {
  return (
    <AuthProvider>
      <Suspense fallback={<WorkspaceLoading />}>
        <SignedInWorkspace feed={feed} />
      </Suspense>
    </AuthProvider>
  );
}

// Server-renders the signed-in workspace. Only the Fixes feed route needs the
// first feed page, so other routes skip that query.
async function SignedInWorkspace({ feed }: { feed: boolean }) {
  const identity = await currentIdentity();
  if (!identity) throw new Error("A signed-in user is required.");
  const { hostedAPI, failure, csrf } = await import("../src/hosted-api");
  let initialState: State | undefined;
  let initialError: string | undefined;
  let initialFeed: BugFeedResult | undefined;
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
    // The CSRF token depends only on the selected owner, so both reads start
    // together instead of waiting for the workspace state.
    const [response, feedResponse] = await Promise.all([
      execute(new Request(new URL("/api/state", origin), { headers })),
      feed
        ? execute(
            new Request(new URL("/api/findings/search", origin), {
              method: "POST",
              headers: {
                ...headers,
                origin,
                "content-type": "application/json",
                "x-lux-csrf": csrf(selectedWorkspace || owner),
              },
              body: JSON.stringify({
                actionableOnly: true,
                page: 1,
                pageSize: 20,
              }),
            }),
          ).catch(() => undefined)
        : undefined,
    ]);
    if (response.ok) {
      initialState = (await response.json()) as State;
      if (feedResponse?.ok)
        initialFeed = (await feedResponse.json()) as BugFeedResult;
    } else initialError = (await response.json()).error;
  } catch (cause) {
    initialError = (await failure(cause).json()).error;
  }
  return (
    <Workspace
      initialState={initialState}
      initialError={initialError}
      initialFeed={initialFeed}
    />
  );
}
