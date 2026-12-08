import { redirect } from "next/navigation";
import { identityKind } from "../src/identity.ts";
import { currentIdentity, signInUrl } from "./identity";
import SignedOutHomepage from "./signed-out-homepage";
import WorkspacePage from "./workspace-page";

export const dynamic = "force-dynamic";
export default async function Page({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const identity = await currentIdentity();
  // The proxy rewrites signed-out visits to the prerendered /signed-out page.
  if (!identity) {
    // A self-hosted server has no public homepage. Keep an invitation link
    // so the visitor returns to it after signing in.
    if (identityKind() === "local") {
      const query = new URLSearchParams();
      for (const [name, value] of Object.entries(await searchParams))
        if (typeof value === "string") query.set(name, value);
      redirect(await signInUrl(query.size ? `/?${query}` : "/"));
    }
    return <SignedOutHomepage />;
  }
  return <WorkspacePage feed />;
}
