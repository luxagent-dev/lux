import { requireIdentity } from "../identity";
import WorkspacePage from "../workspace-page";

export default async function SearchPage() {
  await requireIdentity("/search");
  return <WorkspacePage />;
}
