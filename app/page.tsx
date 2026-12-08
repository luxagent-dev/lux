import { redirect } from "next/navigation";
import { identityKind } from "../src/identity.ts";
import { currentIdentity } from "./identity";
import SignedOutHomepage from "./signed-out-homepage";
import WorkspacePage from "./workspace-page";

export const dynamic = "force-dynamic";
export default async function Page() {
  const identity = await currentIdentity();
  // The proxy rewrites signed-out visits to the prerendered /signed-out page.
  if (!identity) {
    // A self-hosted server has no public homepage.
    if (identityKind() === "password") redirect("/sign-in");
    return <SignedOutHomepage />;
  }
  return <WorkspacePage feed />;
}
