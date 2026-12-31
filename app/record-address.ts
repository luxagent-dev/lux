"use server";

import { currentIdentity } from "./identity";
import { oldPageWorkspace, openPage } from "../src/open-page";
import { UserError } from "../src/domain";
import type { PageKind } from "../src/page-address";

// Resolve an old link through the signed-in person's workspace permissions.
// A missing item and a refused link have the same result.
export async function recordAddress(
  kind: PageKind,
  id: string,
  preferred: string,
  logs: boolean,
  finding?: string,
) {
  if (
    !["agent", "project", "run", "finding", "check"].includes(kind) ||
    typeof id !== "string" ||
    typeof preferred !== "string" ||
    preferred.length > 200 ||
    (logs && kind !== "run") ||
    (finding !== undefined && typeof finding !== "string")
  )
    return;
  const identity = await currentIdentity();
  if (!identity) return;
  try {
    const workspace = await oldPageWorkspace(identity, kind, id, preferred);
    if (!workspace) return;
    const query = new URLSearchParams();
    if (logs && finding) query.set("finding", finding);
    return await openPage(
      identity,
      {
        workspace,
        route: logs ? "logs" : kind,
        record: { kind, key: id },
        query,
      },
      "id",
    );
  } catch (error) {
    if (
      error instanceof UserError &&
      (error.status === 403 || error.status === 404)
    )
      return;
    throw error;
  }
}
