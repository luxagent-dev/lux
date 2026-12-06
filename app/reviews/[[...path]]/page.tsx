import { auth } from "@clerk/nextjs/server";
import { notFound, redirect } from "next/navigation";
import WorkspacePage from "../../workspace-page";
import { authUrl } from "../../auth-redirect";
import { reviewLocation } from "../../../src/review-route.ts";

export const dynamic = "force-dynamic";

export default async function ReviewsPage({
  params,
}: {
  params: Promise<{ path?: string[] }>;
}) {
  const { path = [] } = await params;
  const pathname =
    "/reviews" +
    (path.length ? "/" + path.map(encodeURIComponent).join("/") : "");
  if (!reviewLocation(pathname)) notFound();
  const { userId } = await auth();
  if (!userId) redirect(authUrl("/sign-in", pathname));
  return <WorkspacePage feed={false} />;
}
