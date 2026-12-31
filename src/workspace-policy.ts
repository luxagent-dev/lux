import type { PostgresStore } from "./postgres.ts";
import type { WorkspaceRequest } from "./workspace-request.ts";
import {
  workspacePolicyInput,
  defaultWorkspacePolicy,
} from "./workspace-policy-inputs.ts";
import type { WorkspacePolicy } from "./workspace-policy-inputs.ts";
import type { WorkspaceRole } from "./workspace-roles.ts";
import { ensure } from "./domain.ts";
import type { Agent, Project } from "./domain.ts";
import { modelProvider, runModel } from "./models.ts";
import {
  normalizeApiPath,
  workspacePermission,
} from "./workspace-permissions.ts";
type Store = Pick<PostgresStore, "owner" | "query">;
export async function workspacePolicy(store: Store): Promise<WorkspacePolicy> {
  if (!store.owner.startsWith("workspace:")) return defaultWorkspacePolicy;
  const row = (
    await store.query(
      "SELECT policy FROM lux_workspace_policies WHERE owner=$1",
      [store.owner],
    )
  ).rows[0];
  return row ? workspacePolicyInput.parse(row.policy) : defaultWorkspacePolicy;
}
export function policyOperation(
  method: string,
  rawPath: string,
  role?: WorkspaceRole,
) {
  const path = normalizeApiPath(rawPath).replace(/^\/api(?:\/v1)?(?=\/|$)/, "");
  if (workspacePermission(method, path, role) === "credentials")
    return "credentialRoles" as const;
  if (
    method === "POST" &&
    /^\/(?:projects\/[^/]+\/issue|findings\/[^/]+\/(?:linear|jira))$/.test(path)
  )
    return "exportRoles" as const;
  // Issues are searched only to link one, so the same policy applies.
  if (
    path === "/integrations/linear/issues" ||
    /^\/findings\/[^/]+\/linear\/search$/.test(path)
  )
    return "exportRoles" as const;
  if (
    /^\/(?:runs\/[^/]+\/export|findings\/export|findings\/[^/]+\/report|evidence\/[^/]+\/file|workspace\/data\/export)$/.test(
      path,
    )
  )
    return "exportRoles" as const;
  if (
    method !== "GET" &&
    (/\/(?:runs|continue|budget|verify-fix|repair)$/.test(path) ||
      path.endsWith("/fix-request/check") ||
      (path === "/account" && method === "PUT") ||
      path.startsWith("/workspace/usage/projects/"))
  )
    return "spendingRoles" as const;
}
export async function requireWorkspacePolicy(
  store: Store,
  context: WorkspaceRequest,
  capability = policyOperation(context.method, context.path, context.role),
) {
  if (!context.company) return;
  if (!capability) return;
  const value = await workspacePolicy(store);
  ensure(
    context.role && value[capability].includes(context.role),
    `Workspace policy does not permit your role to ${capability === "credentialRoles" ? "manage credentials" : capability === "exportRoles" ? "export evidence" : "authorize spending"}.`,
    403,
  );
}
export async function requireWorkspaceRunPolicy(
  store: Store,
  agent: Agent,
  project: Project,
  role?: string,
) {
  if (!store.owner.startsWith("workspace:")) return;
  const value = await workspacePolicy(store);
  const model = runModel(agent.model);
  ensure(
    !value.providers || value.providers.includes(modelProvider(model)),
    "Workspace policy does not allow this model provider.",
    403,
  );
  ensure(
    !value.models || value.models.includes(model),
    "Workspace policy does not allow this model.",
    403,
  );
  ensure(
    !value.executions ||
      value.executions.includes(agent.execution || "openai_hosted"),
    "Workspace policy does not allow this execution environment.",
    403,
  );
  ensure(
    !value.origins ||
      [project.origin, ...(agent.additionalOrigins || [])].every((origin) =>
        value.origins!.includes(new URL(origin).origin),
      ),
    "Workspace policy does not allow this target origin.",
    403,
  );
  ensure(
    role && value.spendingRoles.includes(role as WorkspaceRole),
    "Workspace policy does not permit this identity to authorize spending.",
    403,
  );
}
