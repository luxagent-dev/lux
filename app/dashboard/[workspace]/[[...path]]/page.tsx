import { notFound } from "next/navigation";
import { requireIdentity } from "../../../identity";
import WorkspacePage from "../../../workspace-page";
import { pageAddress, withoutPageTitle } from "../../../../src/page-address";
import { openPage, WorkspaceRefusal } from "../../../../src/open-page";
import { UserError } from "../../../../src/domain";

export const dynamic = "force-dynamic";
export const metadata = { robots: { index: false, follow: false } };

export default async function Page({
  params,
  searchParams,
}: {
  params: Promise<{ workspace: string; path?: string[] }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const { workspace, path = [] } = await params;
  const pathname = "/" + [workspace, ...path].map(encodeURIComponent).join("/");
  const query = new URLSearchParams();
  for (const [name, value] of Object.entries(await searchParams))
    if (typeof value === "string") query.set(name, value);
  const page = pageAddress(pathname, query.toString());
  if (!page) notFound();
  const identity = await requireIdentity(
    withoutPageTitle(pathname) + (query.size ? "?" + query : ""),
  );
  const opened = await openPage(identity, page).catch((error) => {
    if (error instanceof WorkspaceRefusal) return error;
    if (
      error instanceof UserError &&
      (error.status === 403 || error.status === 404)
    )
      return;
    throw error;
  });
  if (opened instanceof WorkspaceRefusal)
    return (
      <WorkspacePage
        refusal={{ owner: opened.owner, message: opened.message }}
      />
    );
  if (!opened) notFound();
  return <WorkspacePage opened={{ ...opened, requested: pathname }} />;
}
