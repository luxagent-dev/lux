import { PostgresStore } from "./postgres.ts";
import { ensure } from "./domain.ts";
import {
  withWorkspaceRequest,
  requireWorkspaceGrant,
} from "./workspace-request.ts";
import { requireWorkspacePolicy } from "./workspace-policy.ts";
import { recordWorkspaceAudit } from "./workspace-audit-events.ts";
import { appOrigin } from "./agent-oauth.ts";
import * as z from "zod";

// Company issue requests belong to the workspace. Resolve that workspace
// from the saved request, never from a form field or the last open workspace.
export async function withApprovalStore<T>(
  identity: { owner: string; sessionId?: string },
  id: string,
  work: (store: PostgresStore) => Promise<T>,
  decision?: string,
) {
  const personal = new PostgresStore(identity.owner);
  const row = (
    await personal.query(
      "SELECT owner FROM lux_action_approvals WHERE id=$1 AND action='issue.write' AND owner LIKE 'workspace:%'",
      [z.string().uuid().parse(id)],
    )
  ).rows[0];
  if (!row) return work(personal);
  const store = new PostgresStore(row.owner);
  const request = new Request(appOrigin() + "/api/approvals/requests/" + id, {
    headers: { "x-lux-workspace": store.owner },
  });
  return withWorkspaceRequest(
    request,
    identity.owner,
    undefined,
    (context) =>
      store.transaction(async () => {
        await requireWorkspaceGrant(store, context);
        ensure(
          context.role === "admin",
          "An administrator must review this issue.",
          403,
        );
        await requireWorkspacePolicy(store, context, "exportRoles");
        const result = await work(store);
        if (decision)
          await recordWorkspaceAudit(store, {
            actor: identity.owner,
            action: "issue." + decision,
            resourceId: id,
          });
        return result;
      }),
    identity.sessionId,
  );
}
