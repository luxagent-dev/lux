import { auth } from "@clerk/nextjs/server";
import SignedOutHomepage from "./signed-out-homepage";
import WorkspacePage from "./workspace-page";

export const dynamic = "force-dynamic";
export default async function Page() {
  const { userId } = await auth();
  // The proxy rewrites signed-out visits to the prerendered /signed-out page.
  if (!userId) return <SignedOutHomepage />;
  return <WorkspacePage feed />;
}
