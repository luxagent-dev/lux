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
  try {
    const response = await hostedAPI(
      new Request(new URL("/api/state", origin)),
      owner,
    );
    if (response.ok) {
      const state: State = await response.json();
      initialState = state;
      const feedResponse = await hostedAPI(
        new Request(new URL("/api/findings/search", origin), {
          method: "POST",
          headers: {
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
        initialFeed = {
          items: feed.items.map(({ id, title, impact, suggestedFix }) => ({
            id,
            title,
            impact,
            suggestedFix,
          })),
          total: feed.total,
          pageSize: feed.pageSize,
        };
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
