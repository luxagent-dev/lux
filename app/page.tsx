import { redirect } from "next/navigation";
import { homeReturnPath } from "./auth-redirect";
import { currentIdentity, signInUrl } from "./identity";
import WorkspacePage from "./workspace-page";

export const dynamic = "force-dynamic";
// The workspace. The proxy rewrites signed-out visits to the prerendered
// /signed-out page, so the homepage's styles and fonts stay out of this one.
export default async function Page({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  if (!(await currentIdentity())) {
    // A self-hosted server has no public homepage. Keep an invitation link
    // so the visitor returns to it after signing in.
    const query = new URLSearchParams();
    for (const [name, value] of Object.entries(await searchParams))
      if (typeof value === "string") query.set(name, value);
    redirect(await signInUrl(homeReturnPath(query.size ? `?${query}` : "")));
  }
  return <WorkspacePage />;
}
