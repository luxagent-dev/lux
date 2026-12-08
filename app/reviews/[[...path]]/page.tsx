import { requireIdentity } from "../../identity";
import { notFound } from "next/navigation";
import WorkspacePage from "../../workspace-page";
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
  await requireIdentity(pathname);
  return <WorkspacePage feed={false} />;
}
