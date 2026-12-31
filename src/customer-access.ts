import { TOKEN_CREATOR_ACTIVE } from "./administrator-conditions.ts";
import { requireAccountNotDeleted } from "./account-status.ts";
import { isOperator } from "./operator-access.ts";
import { randomBytes, randomUUID } from "node:crypto";
import * as z from "zod";
import { database, PostgresStore } from "./postgres.ts";
import { digest } from "./secrets.ts";
import { ensure } from "./domain.ts";
import { scheduleEnabled } from "./schedule.ts";

import { recordCredentialUse, scopes } from "./customer-permissions.ts";
import { asBookkeeping } from "./dispatch-pacing.ts";
import { authenticateOAuth } from "./agent-oauth.ts";
export { scopes } from "./customer-permissions.ts";
export type CustomerAccess = {
  id: string;
  kind?: "token" | "oauth";
  owner: string;
  scopes: string[];
  actor?: string;
  serviceAccountId?: string;
  role?: string;
  transport?: "mcp";
};
export function requireSchedulePermission(
  access: CustomerAccess | undefined,
  agent: {
    intervalMinutes: number;
    cronExpression?: string;
    archivedAt?: string;
  },
) {
  ensure(
    !access || !scheduleEnabled(agent) || access.scopes.includes("run"),
    "Scheduled agents require run permission as well as write permission.",
    403,
  );
}
export const tokenSchema = z
  .object({
    name: z.string().trim().min(1).max(100),
    scopes: z.array(z.enum(scopes)).min(1).max(scopes.length),
    expiresInDays: z.number().int().min(1).max(90),
  })
  .strict();

export async function authenticateCustomer(
  request: Request,
): Promise<CustomerAccess> {
  const header = (request.headers.get("authorization") || "").replace(
    /^Bearer +/i,
    "Bearer ",
  );
  if (header.startsWith("Bearer lux_oauth_")) return authenticateOAuth(request);
  ensure(
    /^Bearer lux_[A-Za-z0-9_-]{43}$/.test(header),
    "Connect your agent to Lux, or supply a customer API token.",
    401,
  );
  // The use time is bookkeeping: checking a token is not new work.
  const result = await asBookkeeping(() =>
    database().query(
      `WITH credential AS (
       SELECT t.id,t.owner,t.scopes,t.service_account_id,t.last_used_at FROM lux_customer_tokens t
       WHERE t.token_hash=$1 AND t.revoked_at IS NULL AND t.expires_at>now()
         AND ${TOKEN_CREATOR_ACTIVE}
         AND (t.service_account_id IS NULL OR EXISTS (
           SELECT 1 FROM lux_workspace_service_accounts s JOIN lux_workspaces w USING(owner)
           WHERE s.owner=t.owner AND s.id=t.service_account_id AND s.revoked_at IS NULL AND w.deleted_at IS NULL))
     ), ${recordCredentialUse("lux_customer_tokens")}
     SELECT c.id,c.owner,c.scopes,c.service_account_id AS "serviceAccountId",
       CASE WHEN c.service_account_id IS NOT NULL THEN 'service:' || c.service_account_id::text ELSE c.owner END AS actor,
       (SELECT role FROM lux_workspace_service_accounts s WHERE s.id=c.service_account_id AND s.owner=c.owner) AS role
     FROM credential c`,
      [digest(header.slice(7))],
    ),
  );
  ensure(
    result.rows[0],
    "This API token is invalid, expired, or revoked. Create a new token and reconnect with it.",
    401,
  );
  // A person's own token has neither, and the database says so with null.
  const { serviceAccountId, role, ...access } = result.rows[0];
  return {
    ...access,
    ...(serviceAccountId ? { serviceAccountId, role } : {}),
    kind: "token",
  };
}

export function requiredScope(
  method: string,
  path: string,
): (typeof scopes)[number] {
  path = path.replace(/^\/api(?:\/v1)?(?=\/|$)/, "");
  if (
    path.startsWith("/workspace/billing") ||
    path.startsWith("/workspace/usage")
  )
    return "billing";
  if (
    path.startsWith("/workspace/audit") ||
    path.startsWith("/workspace/data/deletions")
  )
    return "admin";
  if (/^\/workspace\/service-accounts\/[^/]+\/tokens$/.test(path))
    return "admin";
  if (path === "/workspace/invitations/accept") return "write";
  // Only someone who may save an investigation needs to look up its branches.
  if (path === "/repositories/branches") return "write";
  // Only someone who may link an issue needs to search the tracker for one.
  if (
    path === "/integrations/linear/issues" ||
    /^\/findings\/[^/]+\/linear\/search$/.test(path)
  )
    return "write";
  // A private repository shows its code to the workspace, so adding one takes the
  // same permission as connecting GitHub.
  if (/^\/repositories\/private(?:\/|$)/.test(path)) return "credentials";
  if (path === "/workspace/invitations/preview") return "read";
  if (path === "/workspace" || path.startsWith("/workspace/"))
    return method === "GET" ? "read" : "admin";
  if (path === "/operator/cleanup/acknowledge" && method === "POST")
    return "cleanup";
  if (path.startsWith("/operator/")) return "observe";
  if (
    method === "POST" &&
    [
      "/history/search",
      "/findings/search",
      "/findings/export",
      "/findings/views/search",
      "/findings/team",
      "/findings/workflow",
      "/quickstart/plan",
    ].includes(path)
  )
    return "read";
  if (/\/reviews\/(?:search|repositories)$/.test(path)) return "read";
  if (method === "POST" && /^\/findings\/[^/]+\/github-issue$/.test(path))
    return "read";
  if (method === "POST" && /^\/projects\/[^/]+\/issue-preview$/.test(path))
    return "read";
  if (
    path === "/issue-access" ||
    path === "/issue-tracking/destinations" ||
    (method === "PUT" &&
      /^\/projects\/[^/]+\/issue-(?:access|tracking)$/.test(path))
  )
    return "credentials";
  if (method === "PUT" && /^\/projects\/[^/]+\/linear$/.test(path))
    return "credentials";
  if (path.endsWith("/reviews/decision")) return "review";
  if (method === "GET") return "read";
  if (/^\/(?:tokens|connections)(?:\/|$)/.test(path)) return "credentials";
  if (path === "/deployments/github/rules" && method === "POST") return "run";
  if (path.startsWith("/approvals/")) return "write";
  if (/^\/findings\/views\/[^/]+$/.test(path)) return "write";
  if (path.endsWith("/account/evidence-retention") && method === "PUT")
    return "cleanup";
  if (
    /\/account\/(?:openai-key|provider-keys(?:\/(?:anthropic|google))?|webhook(?:\/(?:test|mention|recipients(?:\/[^/]+)?))?)$/.test(
      path,
    )
  )
    return "credentials";
  if (path === "/integrations/jira") return "credentials";
  if (/\/projects\/[^/]+\/verification$/.test(path)) return "run";
  if (/\/projects\/[^/]+\/repairs$/.test(path)) return "credentials";
  if (/\/(?:api-tokens|(?:login-)?credentials)$/.test(path))
    return "credentials";
  if (/^\/runs\/[^/]+\/support-access$/.test(path)) return "write";
  if (path.endsWith("/queued-start")) return "run";
  // Marking fixed and undoing it are queue edits; a check now is a paid run.
  if (/^\/findings\/[^/]+\/fix-request$/.test(path)) return "write";
  if (/^\/findings\/[^/]+\/fix-request\/check$/.test(path)) return "run";
  if (method === "DELETE" || path.endsWith("/cleanup")) return "cleanup";
  if (
    /\/runs$|\/control$|\/verify-fix$|\/repair$|\/preflight$|\/continue$|\/runs\/[^/]+\/budget$/.test(
      path,
    )
  )
    return "run";
  return "write";
}

export async function createToken(store: PostgresStore, input: unknown) {
  const data = tokenSchema.parse(input);
  ensure(
    !store.owner.startsWith("workspace:"),
    "Create workspace tokens under a service account.",
    409,
  );
  return store.transaction(async () => {
    await requireAccountNotDeleted(store);
    ensure(
      !data.scopes.includes("observe") || (await isOperator(store)),
      "Operator access is required for platform logs.",
      403,
    );
    const count = await store.query(
      "SELECT count(*)::int AS n FROM lux_customer_tokens WHERE owner=$1 AND revoked_at IS NULL AND expires_at>now()",
      [store.owner],
    );
    ensure(
      count.rows[0].n < 20,
      "Revoke an API token before creating another.",
      409,
    );
    const token = `lux_${randomBytes(32).toString("base64url")}`;
    const result = await store.query(
      `INSERT INTO lux_customer_tokens(id,owner,name,token_hash,scopes,expires_at)
       VALUES($1,$2,$3,$4,$5,$6) RETURNING id,name,scopes,created_at,expires_at`,
      [
        randomUUID(),
        store.owner,
        data.name,
        digest(token),
        [...new Set(data.scopes)],
        new Date(Date.now() + data.expiresInDays * 86400000),
      ],
    );
    return { ...result.rows[0], token };
  });
}
