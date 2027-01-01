import {
  directoryPolicy,
  workspaceOwnerActive,
  requireManualMembership,
} from "./workspace-directory.ts";
import { recordWorkspaceAudit } from "./workspace-audit-events.ts";
import { createWorkspaceAutomation } from "./service-accounts.ts";
import { randomBytes, randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import * as z from "zod";
import { PostgresStore } from "./postgres.ts";
import { ensure } from "./domain.ts";
import {
  cancelInvitationsTo,
  endAdministratorAccess,
  personAddresses,
} from "./administrator-access.ts";
import {
  INVITATION_ENDED,
  inviterAccountActive,
  WORKSPACE_INVITER_ACTIVE,
} from "./invitation-access.ts";
import { isPersonRemoved } from "./account-status.ts";
import { inviteesNeedAccount } from "./identity.ts";
import { digest } from "./secrets.ts";
import { emailAvailable } from "./email.ts";
import {
  emailWorkspaceInvitation,
  reserveInvitationEmail,
} from "./workspace-invitation-email.ts";
import { jsonBody } from "./request-body.ts";
import {
  currentWorkspaceRequest,
  requireWorkspaceGrant,
} from "./workspace-request.ts";
import {
  personalProfileInput,
  workspaceInput,
  workspaceInvitationInput,
  workspaceAcceptInput,
  workspaceTransferInput,
  workspaceRoleInput,
} from "./workspace-inputs.ts";

const respond = (data: unknown, status = 200) =>
  Response.json(data, { status, headers: { "Cache-Control": "no-store" } });

// The name in a workspace's addresses, and the ones it had before a rename.
// The database assigns the name, on first use for a personal workspace.
const workspaceSlugSql = (owner: string) =>
  `lux_workspace_slug(${owner}) AS slug, ARRAY(SELECT s.slug FROM lux_workspace_slugs s
    WHERE s.owner=${owner} AND NOT s.current ORDER BY s.created_at,s.slug) AS "formerSlugs"`;

export async function workspaceAPI(
  request: Request,
  store: PostgresStore,
  path: string,
  email?: string,
): Promise<Response | undefined> {
  if (
    path !== "/api/workspaces" &&
    !path.startsWith("/api/workspace/") &&
    path !== "/api/workspace"
  )
    return;
  const context = currentWorkspaceRequest();
  ensure(context, "Workspace identity is required.", 401);
  const actor = context.actor;
  const method = request.method;
  if (
    path === "/api/workspaces" &&
    method === "GET" &&
    context.serviceAccountId
  ) {
    const workspace = (
      await store.query(
        `SELECT owner,name,${workspaceSlugSql("lux_workspaces.owner")} FROM lux_workspaces WHERE owner=$1`,
        [store.owner],
      )
    ).rows[0];
    return respond({
      workspaces: [{ ...workspace, role: context.role, personal: false }],
      current: store.owner,
      actor,
    });
  }
  if (path === "/api/workspace/profile" && method === "PUT") {
    ensure(
      !context.accessId && !context.serviceAccountId && actor === store.owner,
      "Sign in to edit your profile.",
      403,
    );
    const profile = personalProfileInput.parse(await jsonBody(request, 42000));
    await store.query(
      "INSERT INTO lux_personal_profiles(owner,name,photo) VALUES($1,$2,$3) ON CONFLICT(owner) DO UPDATE SET name=excluded.name,photo=excluded.photo",
      [actor, profile.name, profile.photo],
    );
    return respond(profile);
  }
  if (path === "/api/workspaces" && method === "GET") {
    const personal = (
      await store.query(`SELECT ${workspaceSlugSql("$1::text")}`, [actor])
    ).rows[0];
    const rows = await store.query(
      `SELECT w.owner,w.name,m.role,false AS personal,${workspaceSlugSql("w.owner")} FROM lux_workspace_members m
       JOIN lux_workspaces w USING(owner) WHERE m.actor=$1 AND m.revoked_at IS NULL AND w.deleted_at IS NULL ORDER BY w.name,w.owner LIMIT 100`,
      [actor],
    );
    return respond({
      profile: context.accessId
        ? undefined
        : (
            await store.query(
              "SELECT name,photo FROM lux_personal_profiles WHERE owner=$1",
              [actor],
            )
          ).rows[0],
      workspaces: [
        {
          owner: actor,
          name: "Personal workspace",
          role: "admin",
          personal: true,
          ...personal,
        },
        ...rows.rows,
      ],
      current: rows.rows.some((row) => row.owner === context.selectedOwner)
        ? context.selectedOwner
        : actor,
      actor,
    });
  }
  if (path === "/api/workspaces" && method === "POST") {
    ensure(
      !context.serviceAccountId,
      "Service accounts cannot own workspaces.",
      403,
    );
    const { name } = workspaceInput.parse(await jsonBody(request));
    return store.transaction(async () => {
      const count = await store.query(
        "SELECT count(*)::int AS n FROM lux_workspaces WHERE owner_actor=$1 AND deleted_at IS NULL",
        [actor],
      );
      ensure(count.rows[0].n < 20, "You can own up to 20 workspaces.", 409);
      const owner = `workspace:${randomUUID()}`;
      await store.query(
        "INSERT INTO lux_workspaces(owner,name,owner_actor) VALUES($1,$2,$3)",
        [owner, name, actor],
      );
      await store.query(
        "INSERT INTO lux_workspace_members(id,owner,actor,email,role) VALUES($1,$2,$3,$4,'admin')",
        [randomUUID(), owner, actor, email || null],
      );
      await createWorkspaceAutomation(store, owner, actor);
      await recordWorkspaceAudit(store, {
        owner,
        actor,
        action: "workspace.created",
        resourceId: owner,
      });
      const names = await store.query(
        `SELECT ${workspaceSlugSql("$1::text")}`,
        [owner],
      );
      return respond({ owner, name, ...names.rows[0] }, 201);
    });
  }
  if (path === "/api/workspace/invitations/preview" && method === "POST") {
    const { token } = workspaceAcceptInput.parse(await jsonBody(request));
    const invitation = (
      await store.query(
        `SELECT w.name,i.email,i.role,i.expires_at,i.accepted_at,i.accepted_by,i.revoked_at,w.deleted_at,
          (SELECT m.email FROM lux_workspace_members m WHERE m.owner=i.owner AND m.actor=i.created_by LIMIT 1) AS inviter
         FROM lux_workspace_invitations i JOIN lux_workspaces w USING(owner) WHERE i.token_hash=$1 AND (i.accepted_at IS NOT NULL OR ${WORKSPACE_INVITER_ACTIVE})`,
        [digest(token)],
      )
    ).rows[0];
    ensure(
      invitation && !invitation.revoked_at && !invitation.deleted_at,
      INVITATION_ENDED,
      404,
    );
    const status = invitation.accepted_at
      ? invitation.accepted_by === actor
        ? "joined"
        : "accepted"
      : new Date(invitation.expires_at).getTime() <= Date.now()
        ? "expired"
        : "pending";
    return respond({
      workspaceName: invitation.name,
      email: invitation.email,
      role: invitation.role,
      invitedBy: invitation.inviter,
      expiresAt: invitation.expires_at,
      status,
      emailMatches: invitation.email === email?.toLowerCase(),
    });
  }
  if (path === "/api/workspace/invitations/accept" && method === "POST") {
    ensure(
      !context.serviceAccountId,
      "Only a person can accept an invitation.",
      403,
    );
    const { token } = workspaceAcceptInput.parse(await jsonBody(request));
    ensure(
      email,
      "Sign in with a verified email address to accept an invitation.",
      403,
    );
    const invitation = (
      await store.query(
        "SELECT owner,created_by,accepted_at FROM lux_workspace_invitations WHERE token_hash=$1",
        [digest(token)],
      )
    ).rows[0];
    ensure(invitation, "Invitation not found.", 404);
    ensure(
      invitation.accepted_at ||
        (await inviterAccountActive(invitation.created_by)),
      INVITATION_ENDED,
      404,
    );
    // Lock the target workspace, not the accepting user's personal account.
    const target = new PostgresStore(invitation.owner, store.pool);
    return target.transaction(async () => {
      await requireManualMembership(target);
      const current = (
        await target.query(
          `SELECT i.*,w.deleted_at AS workspace_deleted,${WORKSPACE_INVITER_ACTIVE} AS inviter_active FROM lux_workspace_invitations i JOIN lux_workspaces w USING(owner) WHERE i.token_hash=$1 FOR UPDATE OF i,w`,
          [digest(token)],
        )
      ).rows[0];
      ensure(
        current &&
          !current.revoked_at &&
          !current.workspace_deleted &&
          (current.accepted_at || current.inviter_active),
        INVITATION_ENDED,
        404,
      );
      ensure(
        current.email === email.toLowerCase(),
        "Sign in with the email address that received this invitation.",
        403,
      );
      if (current.accepted_at) {
        ensure(
          current.accepted_by === actor,
          "Invitation was already accepted.",
          409,
        );
        return respond({ joined: true, owner: invitation.owner });
      }
      ensure(
        new Date(current.expires_at).getTime() > Date.now(),
        "Invitation has expired.",
        409,
      );
      const count = await target.query(
        "SELECT count(*)::int AS n FROM lux_workspace_members WHERE owner=$1 AND revoked_at IS NULL",
        [invitation.owner],
      );
      ensure(
        count.rows[0].n < 500,
        "This workspace has reached its member limit.",
        409,
      );
      // A current member keeps their role, so an invitation can never demote
      // an administrator or the owner. A removed member rejoins with its role.
      await target.query(
        `INSERT INTO lux_workspace_members(id,owner,actor,email,role) VALUES($1,$2,$3,$4,$5) ON CONFLICT(owner,actor) DO UPDATE SET email=EXCLUDED.email,
         role=CASE WHEN lux_workspace_members.revoked_at IS NULL THEN lux_workspace_members.role ELSE EXCLUDED.role END,
         revoked_at=NULL`,
        [
          randomUUID(),
          invitation.owner,
          actor,
          email.toLowerCase(),
          current.role,
        ],
      );
      await target.query(
        "UPDATE lux_workspace_invitations SET accepted_by=$2,accepted_at=now() WHERE id=$1",
        [current.id, actor],
      );
      await recordWorkspaceAudit(target, {
        actor,
        action: "workspace.invitation.accepted",
        resourceId: current.id,
      });
      return respond({ joined: true, owner: invitation.owner });
    });
  }
  ensure(context.company, "Select a company workspace.", 409);
  const grant = requireWorkspaceGrant(store);
  if (path === "/api/workspace" && method === "GET") {
    const saved = directoryPolicy(store);
    const workspace = async () => {
      const row = (
        await store.query(
          'SELECT owner,name,owner_actor AS "ownerActor" FROM lux_workspaces WHERE owner=$1',
          [store.owner],
        )
      ).rows[0];
      return {
        ...row,
        ownerActive: await workspaceOwnerActive(
          store,
          row.ownerActor,
          false,
          saved,
        ),
      };
    };
    const [, details, directory, members, invitations, needAccount] =
      await Promise.all([
        grant,
        workspace(),
        saved,
        store.query(
          "SELECT id,actor,email,role FROM lux_workspace_members WHERE owner=$1 AND revoked_at IS NULL ORDER BY created_at,id LIMIT 500",
          [store.owner],
        ),
        store.query(
          `SELECT i.id,i.email,i.role,i.expires_at AS "expiresAt",
        (SELECT m.email FROM lux_workspace_members m WHERE m.owner=i.owner AND m.actor=i.created_by LIMIT 1) AS "invitedBy"
       FROM lux_workspace_invitations i WHERE i.owner=$1 AND i.revoked_at IS NULL AND i.accepted_at IS NULL AND i.expires_at>now() AND ${WORKSPACE_INVITER_ACTIVE} ORDER BY i.created_at DESC LIMIT 100`,
          [store.owner],
        ),
        inviteesNeedAccount(actor),
      ]);
    return respond({
      ...details,
      role: context.role,
      permissions: context.scopes,
      directoryEnabled: !!directory?.enabled,
      emailsInvitations: emailAvailable(),
      inviteesNeedAccount: needAccount,
      members: members.rows,
      invitations: invitations.rows,
    });
  }
  await grant;
  if (path === "/api/workspace" && method === "PUT") {
    const { name } = workspaceInput.parse(await jsonBody(request));
    await store.query("UPDATE lux_workspaces SET name=$2 WHERE owner=$1", [
      store.owner,
      name,
    ]);
    const names = await store.query(`SELECT ${workspaceSlugSql("$1::text")}`, [
      store.owner,
    ]);
    return respond({ owner: store.owner, name, ...names.rows[0] });
  }
  if (path === "/api/workspace/invitations" && method === "POST") {
    const input = workspaceInvitationInput.parse(await jsonBody(request));
    const { reserved, ...created } = await store.transaction(async () => {
      await requireManualMembership(store);
      const count = await store.query(
        `SELECT count(*)::int AS n FROM lux_workspace_invitations i WHERE i.owner=$1 AND i.revoked_at IS NULL AND i.accepted_at IS NULL AND i.expires_at>now() AND ${WORKSPACE_INVITER_ACTIVE}`,
        [store.owner],
      );
      ensure(
        count.rows[0].n < 100,
        "Cancel an invitation before creating another.",
        409,
      );
      // Invitations add people. Change a member's role on the Members page.
      const existing = await store.query(
        "SELECT 1 FROM lux_workspace_members WHERE owner=$1 AND lower(email)=$2 AND revoked_at IS NULL",
        [store.owner, input.email],
      );
      ensure(
        !existing.rowCount,
        `${input.email} is already a member. Change their role on the Members page.`,
        409,
      );
      await store.query(
        "UPDATE lux_workspace_invitations SET revoked_at=now() WHERE owner=$1 AND email=$2 AND accepted_at IS NULL AND revoked_at IS NULL",
        [store.owner, input.email],
      );
      const token = randomBytes(32).toString("base64url"),
        id = randomUUID();
      await store.query(
        "INSERT INTO lux_workspace_invitations(id,owner,email,token_hash,created_by,expires_at,role) VALUES($1,$2,$3,$4,$5,now()+interval '7 days',$6)",
        [id, store.owner, input.email, digest(token), actor, input.role],
      );
      store.noteAuditResource("workspace-invitation", id, "create");
      return {
        id,
        token,
        reserved: await reserveInvitationEmail(store, id),
        inviteUrl: `${process.env.APP_ORIGIN}/?workspaceInvite=${token}`,
      };
    });
    // Send only after the invitation is saved, so the link always works.
    const emailed =
      reserved &&
      (await emailWorkspaceInvitation({
        email: input.email,
        role: input.role,
        inviteUrl: created.inviteUrl,
        inviter: context.serviceAccountId ? undefined : email,
      }));
    return respond({ ...created, emailed }, 201);
  }
  const revoke = path.match(
    /^\/api\/workspace\/invitations\/([a-f0-9-]{36})$/,
  )?.[1];
  if (revoke && method === "DELETE") {
    await store.query(
      "UPDATE lux_workspace_invitations SET revoked_at=COALESCE(revoked_at,now()) WHERE owner=$1 AND id=$2",
      [store.owner, z.uuid().parse(revoke)],
    );
    return respond({ revoked: true });
  }
  const member = path.match(
    /^\/api\/workspace\/members\/([a-f0-9-]{36})$/,
  )?.[1];
  if (member && method === "PATCH") {
    const { role } = workspaceRoleInput.parse(await jsonBody(request));
    return store.transaction(async () => {
      await requireManualMembership(store);
      const current = (
        await store.query(
          "SELECT m.actor,w.owner_actor FROM lux_workspace_members m JOIN lux_workspaces w USING(owner) WHERE m.owner=$1 AND m.id=$2 AND m.revoked_at IS NULL",
          [store.owner, z.uuid().parse(member)],
        )
      ).rows[0];
      ensure(current, "Member not found.", 404);
      ensure(
        current.actor !== current.owner_actor || role === "admin",
        "The workspace owner must remain an administrator.",
        409,
      );
      await store.query(
        "UPDATE lux_workspace_members SET role=$3 WHERE owner=$1 AND id=$2",
        [store.owner, member, role],
      );
      if (role !== "admin")
        await endAdministratorAccess(store, current.actor, store.owner);
      return respond({ id: member, role });
    });
  }
  if (member && method === "DELETE") {
    // Prefetch addresses before the lock. Membership and permission are
    // checked together again in the transaction.
    const person = (
      await store.query(
        "SELECT actor FROM lux_workspace_members WHERE owner=$1 AND id=$2",
        [store.owner, z.uuid().parse(member)],
      )
    ).rows[0];
    const addresses = person ? await personAddresses(person.actor) : [];
    return store.transaction(async () => {
      await requireManualMembership(store);
      const target = (
        await store.query(
          "SELECT m.actor,w.owner_actor FROM lux_workspace_members m JOIN lux_workspaces w USING(owner) WHERE m.owner=$1 AND m.id=$2",
          [store.owner, z.uuid().parse(member)],
        )
      ).rows[0];
      ensure(target, "Member not found.", 404);
      ensure(
        target.actor !== target.owner_actor,
        "Transfer ownership before removing the workspace owner.",
        409,
      );
      await store.query(
        "UPDATE lux_workspace_members SET revoked_at=COALESCE(revoked_at,now()) WHERE owner=$1 AND id=$2",
        [store.owner, member],
      );
      await endAdministratorAccess(store, target.actor, store.owner);
      await cancelInvitationsTo(
        store,
        target.actor,
        person?.actor === target.actor ? addresses : [],
        store.owner,
      );
      return respond({ revoked: true });
    });
  }
  if (path === "/api/workspace/transfer" && method === "POST") {
    const { memberId } = workspaceTransferInput.parse(await jsonBody(request));
    const people = async () => {
      const { rows } = await store.query(
        `SELECT w.owner_actor AS owner,m.actor AS target,
           EXISTS(SELECT FROM lux_workspace_members o WHERE o.owner=w.owner AND o.actor=w.owner_actor
             AND o.role='admin' AND o.revoked_at IS NULL) AS listed,
           (SELECT to_jsonb(d) FROM lux_workspace_directory d WHERE d.owner=w.owner) AS directory
         FROM lux_workspaces w
         LEFT JOIN lux_workspace_members m ON m.owner=w.owner AND m.id=$2 AND m.revoked_at IS NULL AND m.role='admin'
         WHERE w.owner=$1`,
        [store.owner, memberId],
      );
      return rows[0] as {
        owner: string;
        target: string | null;
        listed: boolean;
        directory: object | null;
      };
    };
    // The company directory can be slow, so ask before holding the workspace.
    const asked = await people();
    const { owner: current, target } = asked;
    const ready = target
      ? workspaceOwnerActive(store, target, true)
      : Promise.resolve(false);
    // Its failure counts only for someone who may transfer the workspace.
    ready.catch(() => {});
    ensure(
      current === actor || !(await workspaceOwnerActive(store, current, true)),
      "Only the workspace owner can transfer ownership.",
      403,
    );
    ensure(target && (await ready), "Choose an active administrator.", 409);
    return store.transaction(async () => {
      // The answers hold only for the same people and directory settings.
      ensure(
        isDeepStrictEqual(await people(), asked),
        "The workspace changed. Try again.",
        409,
      );
      await store.query(
        "UPDATE lux_workspaces SET owner_actor=$2 WHERE owner=$1",
        [store.owner, target],
      );
      return respond({ ownerActor: target });
    });
  }
  return respond({ error: "Workspace operation not found." }, 404);
}

// A deleted identity loses its memberships; company records and running work
// retain workspace ownership. A remaining administrator can explicitly appoint
// a new owner if the deleted identity owned the workspace.
export async function revokeActorWorkspaces(
  actor: string,
  by = "system:clerk",
) {
  const addresses = await personAddresses(actor);
  const personal = new PostgresStore(actor);
  const memberships = await personal.query(
    "SELECT owner FROM lux_workspace_members WHERE actor=$1 AND revoked_at IS NULL ORDER BY owner",
    [actor],
  );
  // Someone put back on a self-hosted server in the meantime keeps their access.
  const gone = async (store: PostgresStore) =>
    !actor.startsWith("local:") || (await isPersonRemoved(store, actor));
  // A company that fails doesn't keep the person in the others.
  let failure: Error | undefined;
  for (const { owner } of memberships.rows) {
    const store = new PostgresStore(owner, personal.pool);
    try {
      await store.transaction(async () => {
        if (!(await gone(store))) return;
        await store.query(
          "UPDATE lux_workspace_members SET revoked_at=now() WHERE owner=$1 AND actor=$2 AND revoked_at IS NULL",
          [owner, actor],
        );
        await endAdministratorAccess(store, actor, owner);
        await cancelInvitationsTo(store, actor, addresses, owner);
        await recordWorkspaceAudit(store, {
          actor: by,
          action: "workspace.member.revoked",
          resourceId: actor,
        });
      });
    } catch (error) {
      failure ??= error as Error;
    }
  }
  // Findings queues, and invitations left from a company they left earlier.
  if (await gone(personal)) await endAdministratorAccess(personal, actor);
  if (failure) throw failure;
}
