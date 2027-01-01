import { randomUUID } from "node:crypto";
import * as z from "zod";
import { PostgresStore } from "./postgres.ts";
import type { WorkspaceRequest } from "./workspace-request.ts";
import { currentWorkspaceRequest } from "./workspace-request.ts";
import {
  clerkClient,
  requireIdentityEnabled,
  verifiedAddresses,
} from "./clerk-identity.ts";
import { personOwner, requirePersonId } from "./identity.ts";
import { ensure, UserError } from "./domain.ts";
import {
  cancelInvitationsTo,
  endAdministratorAccess,
} from "./administrator-access.ts";
import { jsonBody } from "./request-body.ts";
import { recordWorkspaceAudit } from "./workspace-audit-events.ts";
import {
  forgetIdentityChecks,
  rememberIdentityCheck,
  rememberedIdentityCheck,
} from "./workspace-identity-checks.ts";
import {
  directoryInput,
  directorySyncInput,
  defaultDirectoryRoles,
} from "./workspace-directory-inputs.ts";
import type { WorkspaceRole } from "./workspace-roles.ts";
import { allSettled, claimTogether } from "./settled.ts";
import { DIRECTORY_POLICY_SQL } from "./administrator-conditions.ts";
const send = (data: unknown) =>
  Response.json(data, { headers: { "Cache-Control": "no-store" } });
export async function directoryPolicy(
  store: Pick<PostgresStore, "owner" | "query">,
) {
  return (
    await store.query(
      `SELECT * FROM (${DIRECTORY_POLICY_SQL}) d WHERE owner=$1`,
      [store.owner],
    )
  ).rows[0];
}
async function nativeMember(organizationId: string, actor: string) {
  const client = clerkClient();
  const result = await client.organizations
    .getOrganizationMembershipList({
      organizationId,
      userId: [requirePersonId(actor)],
      limit: 2,
    })
    .catch((error) => {
      if (error.status === 404) return { data: [], totalCount: 0 };
      throw error;
    });
  ensure(
    result.data.length <= 1,
    "Directory returned ambiguous membership.",
    403,
  );
  return result.data.find(
    (m) =>
      m.organization.id === organizationId &&
      m.publicUserData?.userId === requirePersonId(actor),
  );
}
export async function directoryRole(
  store: Pick<PostgresStore, "owner" | "query">,
  context: WorkspaceRequest,
  local: WorkspaceRole,
  // The saved policy, when the caller read it with the role.
  saved?: Awaited<ReturnType<typeof directoryPolicy>>,
): Promise<WorkspaceRole> {
  if (context.serviceAccountId) return local;
  const current = saved === undefined ? await directoryPolicy(store) : saved;
  if (!current?.enabled) return local;
  ensure(
    current.required_since,
    "Company SSO must remain enabled for directory-managed access.",
    403,
  );
  const check = context.sessionId && {
    actor: context.actor,
    sessionId: context.sessionId,
    kind: "directory" as const,
    revision: `${current.revision}:${current.organization_id}`,
  };
  const remembered = check
    ? await rememberedIdentityCheck(store, check)
    : undefined;
  if (remembered?.value !== undefined) {
    ensure(
      remembered.value,
      "Your directory does not grant access to this workspace.",
      403,
    );
    return remembered.value as WorkspaceRole;
  }
  const membership = await nativeMember(current.organization_id, context.actor);
  const role =
    (membership &&
      directoryInput.shape.roles.parse(current.roles)[membership.role]) ||
    "";
  if (check && remembered)
    await rememberIdentityCheck(
      store,
      { ...check, generation: remembered.generation },
      role,
      Date.now() + 60000,
    );
  ensure(role, "Your directory does not grant access to this workspace.", 403);
  return role;
}
export async function requireManualMembership(store: PostgresStore) {
  ensure(
    !(await directoryPolicy(store))?.enabled,
    "Manage workspace membership in your company directory.",
    409,
  );
}
// A sync keeps a database connection while it waits for the directory. Requests
// share these places, so other work always finds a free connection.
const SYNCS_AT_ONCE = 3;
let syncing = 0;
const waiting: (() => void)[] = [];
async function withSyncPlace<T>(work: () => Promise<T>) {
  if (syncing < SYNCS_AT_ONCE) syncing++;
  else await new Promise<void>((go) => waiting.push(go));
  try {
    return await work();
  } finally {
    // The next one takes over this place.
    const next = waiting.shift();
    if (next) next();
    else syncing--;
  }
}
async function syncMember(
  store: PostgresStore,
  actor: string,
  eventId?: string,
) {
  // A directory event for this person makes earlier checks stale.
  await forgetIdentityChecks(store.owner, actor);
  // One sync of this person at a time, so a later event can't save its newer
  // answer first. The rest of the workspace doesn't wait for the directory.
  return withSyncPlace(() =>
    store.withLock(`directory:${store.owner}:${actor}`, async () => {
      const asked = await directoryPolicy(store);
      if (!asked?.enabled) return;
      if (eventId) {
        const seen = await store.query(
          "SELECT FROM lux_workspace_directory_events WHERE owner=$1 AND event_id=$2",
          [store.owner, eventId],
        );
        if (seen.rowCount) return;
      }
      // Wait for both, also after a failure, so no question outlives this turn.
      const answers = await allSettled([
        clerkClient()
          .users.getUser(requirePersonId(actor))
          .catch((error) => {
            if (error.status === 404) return null;
            throw error;
          }),
        nativeMember(asked.organization_id, actor),
      ]);
      await store.transaction(() =>
        saveMember(store, actor, asked.organization_id, answers, eventId),
      );
    }),
  );
}
async function saveMember(
  store: PostgresStore,
  actor: string,
  organizationId: string,
  [user, member]: [
    Awaited<
      ReturnType<ReturnType<typeof clerkClient>["users"]["getUser"]>
    > | null,
    Awaited<ReturnType<typeof nativeMember>>,
  ],
  eventId?: string,
) {
  const current = await directoryPolicy(store);
  if (!current?.enabled) return;
  ensure(
    current.organization_id === organizationId,
    "The company directory changed. Try again.",
    409,
  );
  if (eventId)
    await store.query(
      "INSERT INTO lux_workspace_directory_events(owner,event_id) VALUES($1,$2) ON CONFLICT DO NOTHING",
      [store.owner, eventId],
    );
  const roles = directoryInput.shape.roles.parse(current.roles);
  let role = member && roles[member.role];
  try {
    ensure(user, "Directory identity is unavailable.", 403);
    requireIdentityEnabled(user);
  } catch {
    role = undefined;
  }
  const existing = (
    await store.query(
      "SELECT role,revoked_at,email,directory_managed FROM lux_workspace_members WHERE owner=$1 AND actor=$2",
      [store.owner, actor],
    )
  ).rows[0];
  if (role && user) {
    const email =
      user.emailAddresses
        .find((e) => e.id === user.primaryEmailAddressId)
        ?.emailAddress.toLowerCase() || null;
    if (!existing || existing.revoked_at) {
      const count = (
        await store.query(
          "SELECT count(*)::int AS n FROM lux_workspace_members WHERE owner=$1 AND revoked_at IS NULL",
          [store.owner],
        )
      ).rows[0].n;
      ensure(count < 500, "Workspace member limit reached.", 409);
    }
    if (
      existing &&
      !existing.revoked_at &&
      existing.role === role &&
      existing.email === email &&
      existing.directory_managed
    )
      return;
    await store.query(
      "INSERT INTO lux_workspace_members(id,owner,actor,email,role,directory_managed) VALUES($1,$2,$3,$4,$5,true) ON CONFLICT(owner,actor) DO UPDATE SET role=$5,email=$4,revoked_at=NULL,directory_managed=true",
      [randomUUID(), store.owner, actor, email, role],
    );
  } else {
    if (!existing || existing.revoked_at) return;
    await store.query(
      "UPDATE lux_workspace_members SET revoked_at=now(),directory_managed=true WHERE owner=$1 AND actor=$2",
      [store.owner, actor],
    );
  }
  if (role !== "admin") await endAdministratorAccess(store, actor, store.owner);
  if (!role)
    await cancelInvitationsTo(
      store,
      actor,
      user ? verifiedAddresses(user) : [],
      store.owner,
    );
  await recordWorkspaceAudit(store, {
    actor: "system:directory",
    action: role
      ? "workspace.directory.member.synced"
      : "workspace.directory.member.revoked",
    resourceId: actor,
  });
}
// After a failure no other sync starts.
async function syncTogether(syncs: (() => Promise<void>)[]) {
  await claimTogether(
    syncs.length,
    async () => syncs.shift(),
    (sync) => sync(),
    { atOnce: SYNCS_AT_ONCE },
  );
}
export async function directoryNotification(
  type: string,
  data: unknown,
  eventId: string,
) {
  const membership = z.object({
    organization: z.object({ id: z.string().regex(/^org_[A-Za-z0-9_-]+$/) }),
    public_user_data: z.object({
      user_id: z.string().regex(/^user_[A-Za-z0-9_-]+$/),
    }),
  });
  const store = new PostgresStore("system:directory");
  if (/^organizationMembership\.(created|updated|deleted)$/.test(type)) {
    const parsed = membership.parse(data);
    const owner = (
      await store.query(
        "SELECT owner FROM lux_workspace_sso WHERE organization_id=$1",
        [parsed.organization.id],
      )
    ).rows[0]?.owner;
    if (owner)
      await syncMember(
        new PostgresStore(owner, store.pool),
        personOwner(parsed.public_user_data.user_id),
        eventId,
      );
  } else if (type === "user.updated") {
    const { id } = z
      .object({ id: z.string().regex(/^user_[A-Za-z0-9_-]+$/) })
      .parse(data);
    const owners = await store.query(
      "SELECT m.owner FROM lux_workspace_members m JOIN lux_workspace_directory d USING(owner) WHERE m.actor=$1 AND d.enabled ORDER BY m.owner LIMIT 100",
      [personOwner(id)],
    );
    await syncTogether(
      owners.rows.map(
        ({ owner }) =>
          () =>
            syncMember(
              new PostgresStore(owner, store.pool),
              personOwner(id),
              eventId,
            ),
      ),
    );
  }
}
export async function workspaceDirectoryAPI(
  request: Request,
  store: PostgresStore,
  path: string,
) {
  if (!path.startsWith("/api/workspace/directory")) return;
  const context = currentWorkspaceRequest();
  ensure(context?.company, "Select a company workspace.", 409);
  if (path === "/api/workspace/directory" && request.method === "GET") {
    const [saved, sso] = await Promise.all([
      directoryPolicy(store),
      store.query("SELECT 1 FROM lux_workspace_sso WHERE owner=$1", [
        store.owner,
      ]),
    ]);
    return send({
      enabled: !!saved?.enabled,
      configured: !!sso.rowCount,
      roles: saved?.roles || defaultDirectoryRoles,
    });
  }
  const current = await directoryPolicy(store);
  if (path === "/api/workspace/directory" && request.method === "PUT") {
    const input = directoryInput.parse(await jsonBody(request));
    const binding = (
      await store.query("SELECT * FROM lux_workspace_sso WHERE owner=$1", [
        store.owner,
      ])
    ).rows[0];
    ensure(binding, "Connect company SSO first.", 409);
    if (input.enabled) {
      ensure(
        binding.required_since,
        "Require company SSO before enabling directory sync.",
        409,
      );
      const ownerActor = (
        await store.query(
          "SELECT owner_actor FROM lux_workspaces WHERE owner=$1",
          [store.owner],
        )
      ).rows[0].owner_actor;
      // What is wrong with the connection is reported first, so a failure here
      // counts only after that.
      const ownerMember = nativeMember(binding.organization_id, ownerActor);
      ownerMember.catch(() => {});
      const connection =
        await clerkClient().enterpriseConnections.getEnterpriseConnection(
          binding.connection_id,
        );
      ensure(
        connection.active &&
          connection.disableJitProvisioning &&
          connection.organizationId === binding.organization_id,
        "Disable just-in-time provisioning in Clerk before enabling directory sync.",
        409,
      );
      const member = await ownerMember;
      ensure(
        member && input.roles[member.role] === "admin",
        "Keep the workspace owner mapped to administrator.",
        409,
      );
    }
    await store.transaction(() =>
      store.query(
        "INSERT INTO lux_workspace_directory(owner,enabled,roles,revision) VALUES($1,$2,$3,$4) ON CONFLICT(owner) DO UPDATE SET enabled=$2,roles=$3,revision=$4,updated_at=now()",
        [store.owner, input.enabled, JSON.stringify(input.roles), randomUUID()],
      ),
    );
    return send(input);
  }
  if (path === "/api/workspace/directory/sync" && request.method === "POST") {
    ensure(current?.enabled, "Enable directory sync first.", 409);
    const { offset } = directorySyncInput.parse(await jsonBody(request));
    const members =
      await clerkClient().organizations.getOrganizationMembershipList({
        organizationId: current.organization_id,
        offset,
        limit: 10,
        orderBy: "+created_at",
      });
    await syncTogether(
      members.data.flatMap(({ publicUserData }) =>
        publicUserData
          ? [() => syncMember(store, personOwner(publicUserData.userId))]
          : [],
      ),
    );
    return send({
      processed: members.data.length,
      nextOffset:
        offset + members.data.length < members.totalCount
          ? offset + members.data.length
          : null,
    });
  }
  ensure(false, "Directory operation not found.", 404);
}

export async function workspaceOwnerActive(
  store: PostgresStore,
  actor: string,
  parallelReads = false,
  saved = directoryPolicy(store),
) {
  const current = await saved;
  if (current?.enabled) {
    const readUser = async () =>
      clerkClient()
        .users.getUser(requirePersonId(actor))
        .catch((error) => {
          if (error.status === 404) return null;
          throw error;
        });
    const membership = nativeMember(current.organization_id, actor);
    const pendingUser = parallelReads ? readUser() : undefined;
    // A revoked membership is decisive even if the user request fails.
    // Handle early rejection here and await the original promise below.
    pendingUser?.catch(() => {});
    const member = await membership;
    if (
      !member ||
      directoryInput.shape.roles.parse(current.roles)[member.role] !== "admin"
    )
      return false;
    const user = await (pendingUser ?? readUser());
    if (!user) return false;
    try {
      requireIdentityEnabled(user);
      return true;
    } catch (error) {
      if (error instanceof UserError && error.status === 403) return false;
      throw error;
    }
  }
  return !!(
    await store.query(
      "SELECT 1 FROM lux_workspace_members WHERE owner=$1 AND actor=$2 AND role='admin' AND revoked_at IS NULL",
      [store.owner, actor],
    )
  ).rowCount;
}
