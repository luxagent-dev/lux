import { requireActiveAccount } from "./customer-account.ts";
import {
  activeAdministrator,
  removedPerson,
} from "./administrator-conditions.ts";
import { UserError } from "./domain.ts";
import { memberId, personId, personOwner } from "./identity.ts";
import type { PostgresStore } from "./postgres.ts";

// An open invitation works only while whoever made it may still invite people.
// Only administrators can invite, and an administrator can give every role, so
// anyone who stops being one loses all their open invitations.
export const INVITATION_ENDED =
  "This invitation has expired or was cancelled. Ask for a new link.";

// Whether an administrator or service account of company i.owner made
// invitation i. For a service account, its maker counts too.
const companyInviter = (member: string) => `(
  EXISTS(SELECT 1 FROM lux_workspace_members m
    WHERE m.owner=i.owner AND ${member} AND ${activeAdministrator})
  OR EXISTS(SELECT 1 FROM lux_workspace_service_accounts s
    WHERE s.owner=i.owner AND i.created_by='service:'||s.id AND s.role='admin' AND s.revoked_at IS NULL
      AND NOT EXISTS(SELECT 1 FROM lux_workspace_members m
        WHERE m.owner=s.owner AND m.actor=s.created_by AND m.revoked_at>=i.created_at)))`;

// An invitation ends when the person it was sent to is removed from a
// self-hosted server. One made after that works.
const SENT_BEFORE_REMOVAL = `EXISTS(SELECT 1 FROM lux_local_people r
  WHERE lower(r.email)=lower(i.email) AND r.removed_at>=i.created_at)`;

// SQL conditions on invitation i. Findings queue invitations store a person's
// bare ID, and belong to a person's own queue or to a company.
export const WORKSPACE_INVITER_ACTIVE = `(${companyInviter("m.actor=i.created_by")}
  AND NOT ${SENT_BEFORE_REMOVAL})`;
export const FINDING_QUEUE_ACTIVE = `(i.owner NOT LIKE 'workspace:%'
  OR EXISTS(SELECT 1 FROM lux_workspaces w WHERE w.owner=i.owner AND w.deleted_at IS NULL))`;
export const FINDING_INVITER_ACTIVE = `(${FINDING_QUEUE_ACTIVE} AND
  (i.owner IN ('clerk:'||i.created_by,'local:'||i.created_by)
    OR EXISTS(SELECT 1 FROM lux_finding_team_members t
      WHERE t.owner=i.owner AND t.user_id=i.created_by AND t.role='admin')
    OR ${companyInviter("m.actor IN ('clerk:'||i.created_by,'local:'||i.created_by)")})
  AND NOT ${SENT_BEFORE_REMOVAL}
  AND NOT ${removedPerson("i.created_by")}
  AND NOT ${removedPerson("split_part(i.owner,':',2)")})`;

// Whether the sign-in system still allows the person who made an invitation.
// It can block an account without changing any membership. Call this before
// taking a workspace lock, since it can be a network request.
export async function inviterAccountActive(createdBy: string) {
  if (createdBy.startsWith("service:")) return true;
  try {
    await requireActiveAccount(
      personId(createdBy) ? createdBy : personOwner(createdBy),
    );
    return true;
  } catch (error) {
    if (error instanceof UserError && [401, 403].includes(error.status))
      return false;
    throw error;
  }
}

// Cancels the open invitations an actor made, directly or through service
// accounts they made. Without an owner, this covers every company and queue.
// Accepting an invitation locks its row, so the two can't both succeed.
export async function cancelInvitationsFrom(
  store: PostgresStore,
  actor: string,
  owner?: string,
) {
  const makers = `WITH RECURSIVE makers(actor) AS (
    SELECT $1::text
    UNION SELECT 'service:'||s.id FROM makers k
    JOIN lux_workspace_service_accounts s
      ON s.created_by=k.actor AND ($2::text IS NULL OR s.owner=$2))`;
  const cancelled = await store.query(
    `${makers} UPDATE lux_workspace_invitations SET revoked_at=now()
     WHERE created_by IN (SELECT actor FROM makers) AND ($2::text IS NULL OR owner=$2)
       AND accepted_at IS NULL AND revoked_at IS NULL RETURNING id`,
    [actor, owner ?? null],
  );
  for (const { id } of cancelled.rows)
    store.noteAuditResource("workspace-invitation", id, "cancel");
  await store.query(
    `${makers} UPDATE lux_finding_team_invites SET cancelled_at=now()
     WHERE (created_by=$3 OR created_by IN (SELECT actor FROM makers) OR ($2::text IS NULL AND owner=$1))
       AND ($2::text IS NULL OR owner=$2)
       AND accepted_at IS NULL AND cancelled_at IS NULL`,
    [actor, owner ?? null, memberId(actor)],
  );
}
