import { workspacePermission } from "./workspace-permissions.ts";
import { rolePermissions } from "./workspace-roles.ts";
import type { WorkspaceRole } from "./workspace-roles.ts";
import { AsyncLocalStorage } from "node:async_hooks";
import { database } from "./postgres.ts";
import type { PostgresStore } from "./postgres.ts";
import type { CustomerAccess } from "./customer-access.ts";
import { scopes } from "./customer-permissions.ts";
import { ensure } from "./domain.ts";

export type WorkspaceRequest = {
  actor: string;
  owner: string;
  company: boolean;
  scopes: readonly string[];
  delegatedScopes: readonly string[];
  method: string;
  path: string;
  role?: WorkspaceRole;
  selectedOwner?: string;
};
const requests = new AsyncLocalStorage<WorkspaceRequest>();
export const currentWorkspaceRequest = () => requests.getStore();

export async function withWorkspaceRequest<T>(
  request: Request,
  actor: string,
  access: CustomerAccess | undefined,
  work: (context: WorkspaceRequest) => Promise<T>,
): Promise<T> {
  const existing = requests.getStore();
  if (existing) return work(existing);
  const url = new URL(request.url);
  const cookie = !access
    ? request.headers
        .get("cookie")
        ?.match(/(?:^|;\s*)lux_workspace=([^;]*)/)?.[1]
    : undefined;
  const selectedOwner =
    request.headers.get("x-lux-workspace") ||
    url.searchParams.get("workspace") ||
    cookie ||
    actor;
  const identityOperation =
    /^\/api(?:\/v1)?\/(?:workspaces$|workspace\/invitations\/accept$)/.test(
      url.pathname,
    );
  const owner = identityOperation ? actor : selectedOwner;
  ensure(owner.length < 200, "Invalid workspace.", 400);
  // Personal storage keys and encryption contexts remain unchanged.
  const context: WorkspaceRequest = {
    actor,
    owner,
    company: owner !== actor,
    scopes: access?.scopes || scopes,
    delegatedScopes: access?.scopes || scopes,
    method: request.method,
    path: url.pathname,
    selectedOwner,
  };
  if (context.company) {
    ensure(
      /^workspace:[a-f0-9-]{36}$/.test(owner),
      "Workspace not found.",
      404,
    );
    await requireWorkspaceGrant(
      { owner, query: (sql, values) => database().query(sql, values) },
      context,
    );
  }
  return requests.run(context, () => work(context));
}

// Recheck under the workspace transaction lock before customer writes commit.
// Internal execution and cleanup use their own run-scoped authority.
export async function requireWorkspaceGrant(
  store: Pick<PostgresStore, "owner" | "query">,
  context = requests.getStore(),
) {
  if (!context?.company) return;
  ensure(
    store.owner === context.owner,
    "Cross-workspace operations are not permitted.",
    403,
  );
  const member = await store.query(
    `SELECT m.role FROM lux_workspace_members m JOIN lux_workspaces w ON w.owner=m.owner
     WHERE m.owner=$1 AND m.actor=$2 AND m.revoked_at IS NULL AND w.deleted_at IS NULL`,
    [context.owner, context.actor],
  );
  ensure(member.rowCount, "You do not have access to this workspace.", 403);
  const role = member.rows[0].role as WorkspaceRole;
  const allowed = rolePermissions[role];
  ensure(allowed, "Workspace role is invalid.", 403);
  context.role = role;
  context.scopes = allowed.filter((scope) =>
    context.delegatedScopes.includes(scope),
  );
  ensure(
    context.scopes.includes(
      workspacePermission(context.method, context.path, role),
    ),
    "Your workspace role does not permit this operation.",
    403,
  );
}
