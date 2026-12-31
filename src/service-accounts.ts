import { randomBytes, randomUUID } from "node:crypto";
import * as z from "zod";
import { ensure } from "./domain.ts";
import { tokenCreators, tokenOrigin } from "./administrator-access.ts";
import {
  AutomationDenied,
  requireActiveAutomationGrant,
} from "./automation-grants.ts";
import { cancelInvitationsFrom } from "./invitation-access.ts";
import type { Agent } from "./domain.ts";
import type { PostgresStore } from "./postgres.ts";
import type { CustomerAccess } from "./customer-access.ts";
import { jsonBody } from "./request-body.ts";
import { digest } from "./secrets.ts";
import { currentWorkspaceRequest } from "./workspace-request.ts";
import { rolePermissions } from "./workspace-roles.ts";
import type { WorkspaceRole } from "./workspace-roles.ts";
import {
  serviceAccountInput,
  serviceTokenInput,
} from "./service-account-inputs.ts";

const send = (data: unknown, status = 200) =>
  Response.json(data, { status, headers: { "Cache-Control": "no-store" } });
export async function createWorkspaceAutomation(
  store: PostgresStore,
  owner: string,
  actor: string,
) {
  await store.query(
    "INSERT INTO lux_workspace_service_accounts(id,owner,name,role,purpose,created_by) VALUES($1,$2,'Scheduled automation','operator','automation',$3)",
    [randomUUID(), owner, actor],
  );
}

export async function serviceAccountAPI(
  request: Request,
  store: PostgresStore,
  path: string,
): Promise<Response | undefined> {
  if (!path.startsWith("/api/workspace/service-accounts")) return;
  const context = currentWorkspaceRequest();
  ensure(context?.company, "Select a company workspace.", 409);
  const method = request.method;
  if (path === "/api/workspace/service-accounts" && method === "GET") {
    const [accounts, tokens, creators] = await Promise.all([
      store.query(
        'SELECT id,name,role,purpose,created_at AS "createdAt",revoked_at AS "revokedAt" FROM lux_workspace_service_accounts WHERE owner=$1 ORDER BY revoked_at IS NULL DESC,created_at,id LIMIT 100',
        [store.owner],
      ),
      context.role === "admin"
        ? store.query(
            'SELECT id,name,service_account_id AS "serviceAccountId",scopes,expires_at AS "expiresAt",revoked_at AS "revokedAt",last_used_at AS "lastUsedAt" FROM lux_customer_tokens WHERE owner=$1 AND service_account_id IS NOT NULL ORDER BY (revoked_at IS NULL AND expires_at>now()) DESC,created_at DESC LIMIT 500',
            [store.owner],
          )
        : { rows: [] },
      context.role === "admin" ? tokenCreators(store) : undefined,
    ]);
    return send({
      accounts: accounts.rows,
      tokens: tokens.rows.map((token) => ({
        ...token,
        ...creators?.(token.id),
      })),
    });
  }
  if (path === "/api/workspace/service-accounts" && method === "POST") {
    const input = serviceAccountInput.parse(await jsonBody(request));
    return store.transaction(async () => {
      const count = await store.query(
        "SELECT count(*)::int AS n FROM lux_workspace_service_accounts WHERE owner=$1 AND revoked_at IS NULL",
        [store.owner],
      );
      ensure(
        count.rows[0].n < 50,
        "Revoke a service account before creating another.",
        409,
      );
      const id = randomUUID();
      await store.query(
        "INSERT INTO lux_workspace_service_accounts(id,owner,name,role,created_by) VALUES($1,$2,$3,$4,$5)",
        [id, store.owner, input.name, input.role, context.actor],
      );
      store.noteAuditResource("service-account", id, "create");
      return send({ id, ...input }, 201);
    });
  }
  const match = path.match(
    /^\/api\/workspace\/service-accounts\/([a-f0-9-]{36})(\/tokens)?$/,
  );
  if (!match)
    return send({ error: "Service account operation not found." }, 404);
  const id = z.uuid().parse(match[1]);
  if (match[2] && method === "GET") {
    const account = await store.query(
      "SELECT 1 FROM lux_workspace_service_accounts WHERE owner=$1 AND id=$2",
      [store.owner, id],
    );
    ensure(account.rowCount, "Service account not found.", 404);
    const tokens = await store.query(
      "SELECT id,name,scopes,created_at,expires_at,revoked_at,last_used_at FROM lux_customer_tokens WHERE owner=$1 AND service_account_id=$2 ORDER BY (revoked_at IS NULL AND expires_at>now()) DESC,created_at DESC LIMIT 100",
      [store.owner, id],
    );
    const creators = await tokenCreators(store);
    return send(
      tokens.rows.map((token) => ({
        ...token,
        ...creators(token.id),
      })),
    );
  }
  if (!match[2] && method === "PATCH") {
    const input = serviceAccountInput.parse(await jsonBody(request));
    return store.transaction(async () => {
      const updated = await store.query(
        "UPDATE lux_workspace_service_accounts SET name=$3,role=$4 WHERE owner=$1 AND id=$2 AND revoked_at IS NULL RETURNING id,name,role",
        [store.owner, id, input.name, input.role],
      );
      ensure(updated.rowCount, "Service account not found.", 404);
      if (input.role !== "admin")
        await cancelInvitationsFrom(store, `service:${id}`, store.owner);
      return send(updated.rows[0]);
    });
  }
  if (!match[2] && method === "DELETE")
    return store.transaction(async () => {
      const updated = await store.query(
        "UPDATE lux_workspace_service_accounts SET revoked_at=COALESCE(revoked_at,now()) WHERE owner=$1 AND id=$2 RETURNING id",
        [store.owner, id],
      );
      ensure(updated.rowCount, "Service account not found.", 404);
      await store.query(
        "UPDATE lux_customer_tokens SET revoked_at=COALESCE(revoked_at,now()) WHERE owner=$1 AND service_account_id=$2",
        [store.owner, id],
      );
      await cancelInvitationsFrom(store, `service:${id}`, store.owner);
      return send({ revoked: true });
    });
  if (match[2] && method === "POST") {
    const input = serviceTokenInput.parse(await jsonBody(request));
    const requestKey = request.headers.get("idempotency-key");
    ensure(
      requestKey && /^[A-Za-z0-9_-]{16,100}$/.test(requestKey),
      "Supply an Idempotency-Key when issuing a service token.",
      400,
    );
    const issuanceKey = `${digest(context.actor)}:${requestKey}`;
    const fingerprint = digest(
      JSON.stringify({ ...input, scopes: [...new Set(input.scopes)].sort() }),
    );
    return store.transaction(async () => {
      const prior = (
        await store.query(
          "SELECT id,issuance_fingerprint FROM lux_customer_tokens WHERE owner=$1 AND (issuance_key=$2 OR starts_with(issuance_key,$2||':'))",
          [store.owner, issuanceKey],
        )
      ).rows[0];
      if (prior) {
        ensure(
          prior.issuance_fingerprint === fingerprint,
          "This Idempotency-Key was used for a different token request.",
          409,
        );
        return send(
          {
            error:
              "This token was already created. Revoke or rotate it if its value was lost.",
            id: prior.id,
          },
          409,
        );
      }
      const account = (
        await store.query(
          "SELECT role FROM lux_workspace_service_accounts WHERE owner=$1 AND id=$2 AND revoked_at IS NULL",
          [store.owner, id],
        )
      ).rows[0];
      ensure(account, "Service account not found.", 404);
      const allowed = rolePermissions[account.role as WorkspaceRole];
      ensure(
        input.scopes.every((scope) => allowed.includes(scope)),
        "Token permissions must fit the service account role.",
        403,
      );
      if (input.replaceTokenId) {
        const replaced = await store.query(
          "UPDATE lux_customer_tokens SET revoked_at=COALESCE(revoked_at,now()) WHERE owner=$1 AND id=$2 AND service_account_id=$3 AND revoked_at IS NULL RETURNING id",
          [store.owner, input.replaceTokenId, id],
        );
        ensure(
          replaced.rowCount,
          "Choose an active token from this service account to replace.",
          404,
        );
      }
      const count = await store.query(
        "SELECT count(*)::int AS n FROM lux_customer_tokens WHERE owner=$1 AND service_account_id=$2 AND revoked_at IS NULL AND expires_at>now()",
        [store.owner, id],
      );
      ensure(
        count.rows[0].n < 5,
        "Revoke a token before creating another.",
        409,
      );
      const origin = context.serviceTokenId
        ? await tokenOrigin(store, context.serviceTokenId)
        : undefined;
      const token = `lux_${randomBytes(32).toString("base64url")}`,
        tokenId = randomUUID();
      const expiresAt = new Date(
        Date.now() + input.expiresInDays * 86400000,
      ).toISOString();
      await store.query(
        "INSERT INTO lux_customer_tokens(id,owner,name,token_hash,scopes,expires_at,service_account_id,issuance_key,issuance_fingerprint) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)",
        [
          tokenId,
          store.owner,
          input.name,
          digest(token),
          [...new Set(input.scopes)],
          expiresAt,
          id,
          origin ? `${issuanceKey}:${origin}` : issuanceKey,
          fingerprint,
        ],
      );
      store.noteAuditResource("service-token", tokenId, "create");
      return send(
        {
          id: tokenId,
          name: input.name,
          token,
          expires_at: expiresAt,
          scopes: input.scopes,
          serviceAccountId: id,
        },
        201,
      );
    });
  }
  return send({ error: "Service account operation not found." }, 404);
}

export async function workspaceAutomationAccess(
  store: PostgresStore,
  agent?: Pick<Agent, "id" | "automationId">,
): Promise<CustomerAccess | undefined> {
  if (!store.owner.startsWith("workspace:")) return;
  const row = (
    await store.query(
      `SELECT s.id,s.role FROM lux_workspace_service_accounts s JOIN lux_workspaces w USING(owner)
    WHERE s.owner=$1 AND ($2::uuid IS NULL AND s.purpose='automation' OR s.id=$2)
    AND s.revoked_at IS NULL AND w.deleted_at IS NULL`,
      [store.owner, agent?.automationId || null],
    )
  ).rows[0];
  if (!row)
    throw new AutomationDenied(
      "The workspace automation service account is unavailable.",
    );
  const permissions = rolePermissions[row.role as WorkspaceRole];
  if (!permissions.includes("run"))
    throw new AutomationDenied(
      "The workspace automation service account cannot start runs.",
    );
  if (agent?.automationId) await requireActiveAutomationGrant(store, agent);
  return {
    id: `automation:${row.id}`,
    owner: store.owner,
    actor: `service:${row.id}`,
    serviceAccountId: row.id,
    scopes: [...permissions],
    role: row.role,
  };
}
