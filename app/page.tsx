import { auth } from "@clerk/nextjs/server";
import Homepage from "./homepage";
import Workspace from "./workspace";
import type { State } from "../web/model";

export const dynamic = "force-dynamic";
export default async function Page() {
  const { userId } = await auth();
  if (!userId) return <Homepage />;
  const { hostedAPI, failure } = await import("../src/hosted-api");
  let initialState: State | undefined;
  let initialError: string | undefined;
  try {
    const response = await hostedAPI(
      new Request(
        new URL("/api/state", process.env.APP_ORIGIN || "http://localhost"),
      ),
      `clerk:${userId}`,
    );
    if (response.ok) initialState = await response.json();
    else initialError = (await response.json()).error;
  } catch (cause) {
    initialError = (await failure(cause).json()).error;
  }
  return <Workspace initialState={initialState} initialError={initialError} />;
}
