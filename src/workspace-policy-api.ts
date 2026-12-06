import {
  settingRevision,
  requireSettingRevision,
} from "./setting-revisions.ts";
import type { PostgresStore } from "./postgres.ts";
import { currentWorkspaceRequest } from "./workspace-request.ts";
import { workspacePolicy } from "./workspace-policy.ts";
import { workspacePolicyUpdateInput } from "./workspace-policy-inputs.ts";
import { jsonBody } from "./hosted-api.ts";
import { ensure } from "./domain.ts";
export async function workspacePolicyAPI(
  request: Request,
  store: PostgresStore,
  path: string,
) {
  if (path !== "/api/workspace/policy") return;
  ensure(
    currentWorkspaceRequest()?.company,
    "Select a company workspace.",
    409,
  );
  if (request.method === "GET") {
    const policy = await workspacePolicy(store);
    return Response.json(
      { ...policy, revision: settingRevision(policy) },
      { headers: { "Cache-Control": "no-store" } },
    );
  }
  ensure(request.method === "PUT", "Method not allowed.", 405);
  const { expectedRevision, ...policy } = workspacePolicyUpdateInput.parse(
    await jsonBody(request),
  );
  return store.transaction(async () => {
    requireSettingRevision(
      await workspacePolicy(store),
      expectedRevision,
      "Workspace policies changed. Load the latest policies before saving.",
    );
    await store.query(
      "INSERT INTO lux_workspace_policies(owner,policy) VALUES($1,$2) ON CONFLICT(owner) DO UPDATE SET policy=$2,updated_at=now()",
      [store.owner, JSON.stringify(policy)],
    );
    return Response.json(
      { ...policy, revision: settingRevision(policy) },
      { headers: { "Cache-Control": "no-store" } },
    );
  });
}
