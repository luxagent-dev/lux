import { emailAvailable, sendEmail } from "./email.ts";
import { log } from "./operational-logs.ts";
import type { PostgresStore } from "./postgres.ts";
import { workspaceRoleLabels, type WorkspaceRole } from "./workspace-roles.ts";

// Invitations can go to any address, so each limit covers every workspace.
// An owner answers for everyone who invites people to their workspaces,
// including other administrators and service accounts.
const DAILY_LIMITS = { address: 3, owner: 20, total: 100 };

// Counts name+tag@ and n.ame@ as name@, since they often share one inbox.
export const inbox = (column: string) =>
  `replace(split_part(split_part(${column},'@',1),'+',1),'.','')||'@'||split_part(${column},'@',2)`;

// Takes one email from the day's allowance. Returns false when the person
// inviting must share the link instead. Call this in the transaction that
// saves the invitation. One lock covers the count and the write, so simultaneous invitations cannot pass a limit together. Failed
// emails count, so retries stay limited too.
export async function reserveInvitationEmail(store: PostgresStore, id: string) {
  if (!emailAvailable()) return false;
  await store.query(
    "SELECT pg_advisory_xact_lock(hashtextextended('lux-invitation-email',0))",
  );
  const reserved = await store.query(
    `WITH target AS (
       SELECT i.id,i.email,w.owner_actor FROM lux_workspace_invitations i
       JOIN lux_workspaces w USING(owner) WHERE i.id=$1 AND i.owner=$2
     ), sent AS (
       SELECT count(*) FILTER (WHERE ${inbox("i.email")}=${inbox("t.email")}) AS address,
         count(*) FILTER (WHERE i.emailed_for=t.owner_actor) AS owner,
         count(i.id) AS total
       FROM target t LEFT JOIN lux_workspace_invitations i
         ON i.emailed_at>now()-interval '1 day'
     )
     UPDATE lux_workspace_invitations i SET emailed_at=now(),emailed_for=t.owner_actor
     FROM target t,sent s
     WHERE i.id=t.id AND s.address<$3 AND s.owner<$4 AND s.total<$5`,
    [
      id,
      store.owner,
      DAILY_LIMITS.address,
      DAILY_LIMITS.owner,
      DAILY_LIMITS.total,
    ],
  );
  if (!reserved.rowCount)
    log.warn("Invitation email skipped at a daily limit.");
  return !!reserved.rowCount;
}

// Emails a saved invitation. A failed email never undoes the invitation. The
// workspace name stays out: its owner could use it to send any message, link
// or phone number to strangers from Lux. The join page shows the name.
export async function emailWorkspaceInvitation(invitation: {
  email: string;
  role: WorkspaceRole;
  inviteUrl: string;
  inviter?: string;
}) {
  try {
    const inviter = invitation.inviter || "An administrator";
    await sendEmail({
      to: invitation.email,
      subject: "You’re invited to a workspace on Lux",
      text: [
        `${inviter} invited you to join a workspace on Lux. Your role: ${workspaceRoleLabels[invitation.role].toLowerCase()}.`,
        `Join the workspace: ${invitation.inviteUrl}`,
        `Sign in as ${invitation.email} to join. This link works for 7 days.`,
        "If you didn't expect this, ignore this email.",
      ].join("\n\n"),
    });
    return true;
  } catch (error) {
    log.error("Invitation email was not sent.", error);
    return false;
  }
}
