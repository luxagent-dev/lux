import { cookies } from "next/headers";
import { auth } from "@clerk/nextjs/server";
import Homepage from "./homepage";
import Workspace from "./workspace";
import WorkspaceSignIn from "./workspace-sign-in";
import type { State } from "../web/model";
import type { BugFeedResult } from "../web/bug-feed.tsx";

export const dynamic = "force-dynamic";
export default async function Page() {
  const { userId } = await auth();
  if (!userId)
    return (
      <>
        <WorkspaceSignIn />
        <Homepage />
      </>
    );
  const { hostedAPI, failure } = await import("../src/hosted-api");
  let initialState: State | undefined;
  let initialError: string | undefined;
  let initialFeed: BugFeedResult | undefined;
  const origin = process.env.APP_ORIGIN || "http://localhost";
  const owner = `clerk:${userId}`;
  const selectedWorkspace = (await cookies()).get("lux_workspace")?.value;
  const workspaceHeaders = selectedWorkspace
    ? { "x-lux-workspace": selectedWorkspace }
    : undefined;
  try {
    const response = await hostedAPI(
      new Request(new URL("/api/state", origin), { headers: workspaceHeaders }),
      owner,
    );
    if (response.ok) {
      const state: State = await response.json();
      initialState = state;
      const feedResponse = await hostedAPI(
        new Request(new URL("/api/findings/search", origin), {
          method: "POST",
          headers: {
            ...workspaceHeaders,
            origin,
            "content-type": "application/json",
            "x-lux-csrf": state.csrf,
          },
          body: JSON.stringify({ actionableOnly: true, page: 1, pageSize: 20 }),
        }),
        owner,
      );
      if (feedResponse.ok) {
        const feed: BugFeedResult = await feedResponse.json();
        initialFeed = feed;
      }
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
