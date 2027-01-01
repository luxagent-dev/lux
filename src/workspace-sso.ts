import { clerkClient, requireIdentityEnabled } from "./clerk-identity.ts";
import { requirePersonId } from "./identity.ts";
import { randomUUID } from "node:crypto";
import { ensure } from "./domain.ts";
import { PostgresStore } from "./postgres.ts";
import { requireOperator } from "./operator-access.ts";
import { jsonBody } from "./hosted-api.ts";
import {
  CompanySignInRequired,
  currentWorkspaceRequest,
} from "./workspace-request.ts";
import type { WorkspaceRequest } from "./workspace-request.ts";
import { recordWorkspaceAudit } from "./workspace-audit-events.ts";
import { allSettled } from "./settled.ts";
import {
  rememberIdentityCheck,
  rememberedIdentityCheck,
} from "./workspace-identity-checks.ts";
import {
  workspaceSsoInput,
  ssoSessionRevocationInput,
  ssoBindingInput,
  ssoRecoveryInput,
} from "./workspace-sso-inputs.ts";
const send = (data: unknown) =>
  Response.json(data, { headers: { "Cache-Control": "no-store" } });
async function connection(id: string, organizationId: string, status = 409) {
  const value =
    await clerkClient().enterpriseConnections.getEnterpriseConnection(id);
  ensure(
    value.organizationId === organizationId &&
      value.active &&
      value.disableAdditionalIdentifications &&
      value.authenticatable,
    "The enterprise connection must be active, organization-bound, and require SSO.",
    status,
  );
  return value;
}
// Clerk owns SAML/OIDC and verified-domain sign-in enforcement. Lux never
// accepts a domain or enterprise identity asserted by a browser or API token.
export async function requireWorkspaceSso(
  store: Pick<PostgresStore, "query" | "owner">,
  context: WorkspaceRequest,
  // Null when the workspace has no company sign-in.
  row: {
    organization_id: string;
    connection_id: string;
    required_since: string | null;
    revision: string;
  } | null,
) {
  if (
    context.serviceAccountId ||
    (context.path.endsWith("/workspace/sso") && context.method === "GET")
  )
    return;
  if (!row?.required_since) return;
  const requiredSince = new Date(row.required_since).getTime();
  ensure(
    !context.chatConnectionId,
    "Chat commands aren't available for this workspace because it requires single sign-on. Use Lux on the web instead.",
    403,
  );
  if (!context.sessionId) throw new CompanySignInRequired();
  if (context.ssoRevision === row.revision) return;
  const check = {
    actor: context.actor,
    sessionId: context.sessionId,
    kind: "sso" as const,
    revision: row.revision,
  };
  const remembered = await rememberedIdentityCheck(store, check);
  if (remembered.value !== undefined) {
    context.ssoRevision = row.revision;
    return;
  }
  const client = clerkClient();
  const [session, user, provider] = await Promise.all([
    client.sessions.getSession(context.sessionId),
    client.users.getUser(requirePersonId(context.actor)),
    connection(row.connection_id, row.organization_id, 403),
  ]);
  requireIdentityEnabled(user);
  const primary = user.emailAddresses
    .find(
      (e) =>
        e.id === user.primaryEmailAddressId &&
        e.verification?.status === "verified",
    )
    ?.emailAddress.toLowerCase();
  ensure(
    session.userId === requirePersonId(context.actor) &&
      session.status === "active" &&
      !session.actor &&
      session.expireAt > Date.now() &&
      session.createdAt >= requiredSince,
    "Sign out and sign in through company SSO to continue.",
    403,
  );
  ensure(
    !user.banned &&
      !user.locked &&
      primary &&
      provider.domains.some(
        (domain) => domain.toLowerCase() === primary.split("@")[1],
      ) &&
      user.enterpriseAccounts.some(
        (e) =>
          e.active &&
          (e.lastAuthenticatedAt || 0) >= requiredSince &&
          e.emailAddress.toLowerCase() === primary &&
          e.enterpriseConnection?.id === row.connection_id &&
          e.enterpriseConnection?.active,
      ),
    "Your company SSO identity is unavailable.",
    403,
  );
  await rememberIdentityCheck(
    store,
    { ...check, generation: remembered.generation },
    "verified",
    session.expireAt,
  );
  context.ssoRevision = row.revision;
}
export async function workspaceSsoAPI(
  request: Request,
  store: PostgresStore,
  path: string,
) {
  const context = currentWorkspaceRequest();
  if (path.startsWith("/api/operator/workspace-sso")) {
    ensure(context && !context.company, "Operator access is required.", 403);
    await requireOperator(store, "edit", context.actor);
    const recovery =
      path === "/api/operator/workspace-sso/recover" &&
      request.method === "POST";
    ensure(
      recovery ||
        (path === "/api/operator/workspace-sso" && request.method === "PUT"),
      "Method not allowed.",
      405,
    );
    const input = (recovery ? ssoRecoveryInput : ssoBindingInput).parse(
      await jsonBody(request),
    );
    const target = new PostgresStore(input.workspace, store.pool);
    if (!recovery) {
      const binding = ssoBindingInput.parse(input);
      // What is wrong with the connection is reported first.
      const [provider, org] = await allSettled([
        connection(binding.connectionId, binding.organizationId),
        clerkClient().organizations.getOrganization({
          organizationId: binding.organizationId,
        }),
      ]);
      ensure(
        org.privateMetadata.luxWorkspaceOwner === input.workspace,
        "The identity organization must be bound to this Lux workspace in Clerk private metadata.",
        409,
      );
      ensure(
        provider.domains.length > 0,
        "Configure a verified enterprise domain first.",
        409,
      );
      return target.transaction(async () => {
        const existing = (
          await target.query(
            "SELECT required_since FROM lux_workspace_sso WHERE owner=$1",
            [target.owner],
          )
        ).rows[0];
        ensure(
          !existing?.required_since,
          "Disable SSO before replacing its connection.",
          409,
        );
        await target.query(
          "INSERT INTO lux_workspace_sso(owner,organization_id,connection_id,revision,change_reason) VALUES($1,$2,$3,$4,$5) ON CONFLICT(owner) DO UPDATE SET organization_id=$2,connection_id=$3,revision=$4,change_reason=$5,updated_at=now()",
          [
            target.owner,
            binding.organizationId,
            binding.connectionId,
            randomUUID(),
            binding.reason,
          ],
        );
        await recordWorkspaceAudit(target, {
          actor: context.actor,
          action: "workspace.sso.bound",
          resourceId: binding.connectionId,
        });
        return send({ configured: true });
      });
    }
    return target.transaction(async () => {
      await target.query(
        "UPDATE lux_workspace_directory SET enabled=false,revision=$2,updated_at=now() WHERE owner=$1",
        [target.owner, randomUUID()],
      );
      await target.query(
        "UPDATE lux_workspace_sso SET required_since=NULL,revision=$2,change_reason=$3,updated_at=now() WHERE owner=$1",
        [target.owner, randomUUID(), input.reason],
      );
      await recordWorkspaceAudit(target, {
        actor: context.actor,
        action: "workspace.sso.recovered",
        resourceId: target.owner,
      });
      return send({ required: false });
    });
  }
  if (
    path !== "/api/workspace/sso" &&
    path !== "/api/workspace/sso/revoke-sessions"
  )
    return;
  ensure(context?.company, "Select a company workspace.", 409);
  const current = (
    await store.query(
      "SELECT organization_id,connection_id,required_since FROM lux_workspace_sso WHERE owner=$1",
      [store.owner],
    )
  ).rows[0];
  if (path === "/api/workspace/sso/revoke-sessions") {
    ensure(request.method === "POST", "Method not allowed.", 405);
    ssoSessionRevocationInput.parse(await jsonBody(request));
    ensure(
      current?.required_since,
      "Require company SSO before revoking workspace sessions.",
      409,
    );
    await store.query(
      "UPDATE lux_workspace_sso SET required_since=clock_timestamp(),revision=$2,updated_at=now() WHERE owner=$1",
      [store.owner, randomUUID()],
    );
    return send({ required: true, revoked: true });
  }
  if (request.method === "GET")
    return send({
      configured: !!current,
      required: !!current?.required_since,
      organizationId: current?.organization_id,
      connectionId: current?.connection_id,
      requiredSince: current?.required_since,
      signInUrl: "/sign-in",
    });
  ensure(request.method === "PUT", "Method not allowed.", 405);
  const input = workspaceSsoInput.parse(await jsonBody(request));
  ensure(
    current,
    "Ask your Lux administrator to connect your identity provider.",
    409,
  );
  if (!input.required) {
    const row = await store.query(
      "SELECT 1 FROM lux_workspace_directory WHERE owner=$1 AND enabled",
      [store.owner],
    );
    ensure(!row.rowCount, "Disable directory sync before disabling SSO.", 409);
  }
  if (input.required)
    await connection(current.connection_id, current.organization_id);
  await store.query(
    "UPDATE lux_workspace_sso SET required_since=CASE WHEN $2 THEN COALESCE(required_since,clock_timestamp()) ELSE NULL END,revision=$3,updated_at=now() WHERE owner=$1",
    [store.owner, input.required, randomUUID()],
  );
  return send({ required: input.required });
}
