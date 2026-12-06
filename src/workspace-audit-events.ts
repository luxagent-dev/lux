import type { PostgresStore } from "./postgres.ts";
import type { WorkspaceRequest } from "./workspace-request.ts";

export type AuditedResource = { kind: string; id: string; operation: string };
export async function recordWorkspaceAudit(
  store: Pick<PostgresStore, "owner" | "query">,
  event: {
    owner?: string;
    actor: string;
    action: string;
    resourceId?: string;
    outcome?: "succeeded" | "denied";
    resources?: AuditedResource[];
    resourceCount?: number;
  },
) {
  await store.query(
    "INSERT INTO lux_workspace_audit(owner,actor,action,resource_id,outcome,resources,resource_count) VALUES($1,$2,$3,$4,$5,$6::jsonb,$7)",
    [
      event.owner || store.owner,
      event.actor,
      event.action,
      event.resourceId || null,
      event.outcome || "succeeded",
      JSON.stringify(event.resources || []),
      event.resourceCount || 0,
    ],
  );
}
let patterns: { method: string; path: string; pattern: RegExp }[] | undefined;
async function requestAction(context: WorkspaceRequest) {
  if (!patterns) {
    const { customerGuide } = await import("./customer-guide.ts");
    patterns = customerGuide.operations.map(([method, path]) => ({
      method: method!,
      path: path!,
      pattern: new RegExp(
        "^" +
          path!
            .split("/")
            .map((segment) =>
              /^\{\w+\}$/.test(segment)
                ? "[^/]+"
                : segment.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"),
            )
            .join("/") +
          "$",
      ),
    }));
  }
  const path = context.path.replace(/^\/api(?:\/v1)?/, "");
  return `${context.method} ${patterns.find((route) => route.method === context.method && route.pattern.test(path))?.path || "/unknown"}`;
}

export async function auditWorkspaceMutation(
  store: PostgresStore,
  context: WorkspaceRequest | undefined,
  resources: AuditedResource[],
  resourceCount: number,
) {
  if (!context?.company) return;
  await recordWorkspaceAudit(store, {
    actor: context.actor,
    action: await requestAction(context),
    resourceId: context.path.match(/\b[a-f0-9]{8}-[a-f0-9-]{27,}\b/)?.[0],
    resources,
    resourceCount,
  });
}
export async function auditWorkspaceDenial(
  connection: Pick<PostgresStore, "query">,
  context: WorkspaceRequest,
) {
  if (!context.company || !context.role) return;
  // This lock keeps per-workspace event IDs in commit order, including
  // denials recorded outside the rejected command's rolled-back transaction.
  await connection.query(
    `WITH workspace_lock AS MATERIALIZED (SELECT pg_advisory_xact_lock(hashtextextended($1,0)))
    INSERT INTO lux_workspace_audit(owner,actor,action,outcome) SELECT $1,$2,$3,'denied' FROM workspace_lock`,
    [context.owner, context.actor, await requestAction(context)],
  );
}

export async function auditWorkspaceExport(
  store: PostgresStore,
  context: WorkspaceRequest | undefined,
) {
  if (!context?.company) return;
  return store.transaction(async () =>
    recordWorkspaceAudit(store, {
      actor: context.actor,
      action: await requestAction(context),
      resourceId: context.path.match(/\b[a-f0-9]{8}-[a-f0-9-]{27,}\b/)?.[0],
    }),
  );
}
