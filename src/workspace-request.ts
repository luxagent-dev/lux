import { auditWorkspaceDenial } from "./workspace-audit-events.ts";
import { log } from "./operational-logs.ts";
import {
  actsForPerson,
  normalizeApiPath,
  workspacePermission,
} from "./workspace-permissions.ts";
import { rolePermissions } from "./workspace-roles.ts";
import type { WorkspaceRole } from "./workspace-roles.ts";
import { AsyncLocalStorage } from "node:async_hooks";
import { database } from "./postgres.ts";
import type { PostgresStore } from "./postgres.ts";
import type { CustomerAccess } from "./customer-access.ts";
import { scopes } from "./customer-permissions.ts";
import { ensure, UserError } from "./domain.ts";
import {
  DIRECTORY_POLICY_SQL,
  TOKEN_CREATOR_ACTIVE,
} from "./administrator-conditions.ts";

export type WorkspaceRequest = {
  chatConnectionId?: string;
  accessId?: string;
  accessKind?: "token" | "oauth";
  sessionId?: string;
  ssoRevision?: string;
  actor: string;
  owner: string;
  company: boolean;
  scopes: readonly string[];
  delegatedScopes: readonly string[];
  method: string;
  path: string;
  role?: WorkspaceRole;
  selectedOwner?: string;
  serviceAccountId?: string;
  serviceTokenId?: string;
};
// Work without a signed-in person, such as automatic filing, always gets this.
export class CompanySignInRequired extends UserError {
  constructor() {
    super(
      "Sign in through company SSO to access this workspace. Use a workspace service account for automation.",
      403,
    );
  }
}
const requests = new AsyncLocalStorage<WorkspaceRequest>();
export const currentWorkspaceRequest = () => requests.getStore();

// Once access is checked, only operation parameters belong in the query schema.
export function operationQuery(request: Request) {
  const { searchParams } = new URL(request.url);
  searchParams.delete("workspace");
  return Object.fromEntries(searchParams);
}

export async function withWorkspaceRequest<T>(
  request: Request,
  actor: string,
  access: CustomerAccess | undefined,
  work: (context: WorkspaceRequest) => Promise<T>,
  sessionId?: string,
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
    access?.owner ||
    actor;
  const identityOperation = actsForPerson(url.pathname);
  const owner =
    identityOperation && !access?.serviceAccountId ? actor : selectedOwner;
  ensure(owner.length < 200, "Invalid workspace.", 400);
  // Personal storage keys and encryption contexts remain unchanged.
  const context: WorkspaceRequest = {
    sessionId,
    accessId: access?.kind ? access.id : undefined,
    accessKind: access?.kind,
    actor,
    owner,
    company: owner !== actor,
    scopes: access?.scopes || scopes,
    delegatedScopes: access?.scopes || scopes,
    method: request.method,
    path: normalizeApiPath(url.pathname),
    selectedOwner,
    chatConnectionId:
      owner === actor
        ? undefined
        : access?.id.match(/^chat:(?:slack|discord):([a-f0-9-]{36})$/)?.[1],
    serviceAccountId: access?.serviceAccountId,
    serviceTokenId:
      access?.serviceAccountId && /^[a-f0-9-]{36}$/.test(access.id)
        ? access.id
        : undefined,
  };
  if (context.company) {
    ensure(
      /^workspace:[a-f0-9-]{36}$/.test(owner),
      "Workspace not found.",
      404,
    );
    try {
      await requireWorkspaceGrant(
        { owner, query: (sql, values) => database().query(sql, values) },
        context,
      );
    } catch (error) {
      try {
        await auditWorkspaceDenial(database(), context);
      } catch {
        log.error("Workspace denial audit failed.");
      }
      throw error;
    }
  }
  return requests.run(context, async () => {
    try {
      const result = await work(context);
      if (result instanceof Response && result.status === 403) {
        try {
          await auditWorkspaceDenial(database(), context);
        } catch {
          log.error("Workspace denial audit failed.");
        }
      }
      return result;
    } catch (error) {
      if (error instanceof UserError && error.status === 403) {
        try {
          await auditWorkspaceDenial(database(), context);
        } catch {
          log.error("Workspace denial audit failed.");
        }
      }
      throw error;
    }
  });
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
  const member = context.serviceAccountId
    ? await store.query(
        `SELECT s.role FROM lux_workspace_service_accounts s JOIN lux_workspaces w USING(owner)
     WHERE s.owner=$1 AND s.id=$2 AND s.revoked_at IS NULL AND w.deleted_at IS NULL
       AND ($3::uuid IS NULL OR EXISTS(SELECT 1 FROM lux_customer_tokens t WHERE t.owner=s.owner AND t.id=$3
         AND t.service_account_id=s.id AND t.revoked_at IS NULL AND t.expires_at>now()
         AND ${TOKEN_CREATOR_ACTIVE}))`,
        [
          context.owner,
          context.serviceAccountId,
          context.serviceTokenId || null,
        ],
      )
    : await store.query(
        // Company sign-in and directory settings also decide access, so read
        // them here instead of asking twice more.
        `SELECT m.role,
       (SELECT to_jsonb(s) FROM lux_workspace_sso s WHERE s.owner=m.owner) AS sso,
       (SELECT to_jsonb(d) FROM (${DIRECTORY_POLICY_SQL}) d WHERE d.owner=m.owner) AS directory
     FROM lux_workspace_members m JOIN lux_workspaces w ON w.owner=m.owner
     WHERE m.owner=$1 AND m.actor=$2 AND m.revoked_at IS NULL AND w.deleted_at IS NULL`,
        [context.owner, context.actor],
      );
  ensure(member.rowCount, "You do not have access to this workspace.", 403);
  // Check SSO before the directory so a request without a company session
  // never causes a directory lookup.
  const { requireWorkspaceSso } = await import("./workspace-sso.ts");
  const { role: saved, sso, directory } = member.rows[0];
  await requireWorkspaceSso(store, context, sso);
  const { directoryRole } = await import("./workspace-directory.ts");
  const role = await directoryRole(
    store,
    context,
    saved as WorkspaceRole,
    directory,
  );
  const allowed = rolePermissions[role];
  ensure(allowed, "Workspace role is invalid.", 403);
  context.role = role;
  context.scopes = allowed.filter((scope) =>
    context.delegatedScopes.includes(scope),
  );
  // A change that is not a published operation needs an administrator, so a
  // new route is never open to other roles by default.
  const { customerOperation } = await import("./customer-operations.ts");
  const permission =
    context.method !== "GET" && !customerOperation(context.method, context.path)
      ? "admin"
      : workspacePermission(context.method, context.path, role);
  ensure(
    context.scopes.includes(permission),
    "Your workspace role does not permit this operation.",
    403,
  );
  const { requireWorkspacePolicy } = await import("./workspace-policy.ts");
  await requireWorkspacePolicy(store, context);
}

// Trusted background requests restore saved, bounded authority and recheck it
// while holding the workspace lock. This is not a public identity assertion.
export async function withSavedWorkspaceRequest<T>(
  store: PostgresStore,
  context: WorkspaceRequest,
  work: () => Promise<T>,
) {
  await requireWorkspaceGrant(store, context);
  return requests.run(context, work);
}
