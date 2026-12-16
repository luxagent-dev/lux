import { emailAvailable, sendEmail } from "./email.ts";
import { log } from "./operational-logs.ts";
import type { PostgresStore } from "./postgres.ts";
import { workspaceRoleLabels, type WorkspaceRole } from "./workspace-roles.ts";

// Invitations can go to any address, so each limit covers every workspace.
// An owner answers for everyone who invites people to their workspaces,
// including other administrators and service accounts.
const DAILY_LIMITS = { address: 3, owner: 20, total: 100 };

// Mail apps turn anything that looks like an address into a link. An email
// from Lux must not carry a link that the person inviting chose.
function emailName(name: string) {
  const plain = name
    .replace(/\p{C}+/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!plain || /[:/\\@]|[.。．｡]\S/u.test(plain)) return "a workspace";
  return `“${plain.length > 60 ? `${plain.slice(0, 59)}…` : plain}”`;
}

// Takes one email from the day's allowance and returns the workspace name, or
// nothing when the person inviting must share the link instead. Call this in
// the transaction that saves the invitation. One lock covers the count and the
// write, so simultaneous invitations cannot pass a limit together. Failed
// emails count, so retries stay limited too.
export async function reserveInvitationEmail(store: PostgresStore, id: string) {
  if (!emailAvailable()) return;
  await store.query(
    "SELECT pg_advisory_xact_lock(hashtextextended('lux-invitation-email',0))",
  );
  const reserved = await store.query(
    `WITH target AS (
       SELECT i.id,i.email,w.owner_actor,w.name FROM lux_workspace_invitations i
       JOIN lux_workspaces w USING(owner) WHERE i.id=$1 AND i.owner=$2
     ), sent AS (
       SELECT count(*) FILTER (WHERE i.email=t.email) AS address,
         count(*) FILTER (WHERE w.owner_actor=t.owner_actor) AS owner,
         count(i.id) AS total
       FROM target t LEFT JOIN lux_workspace_invitations i
         ON i.emailed_at>now()-interval '1 day'
       LEFT JOIN lux_workspaces w ON w.owner=i.owner
     )
     UPDATE lux_workspace_invitations i SET emailed_at=now() FROM target t,sent s
     WHERE i.id=t.id AND s.address<$3 AND s.owner<$4 AND s.total<$5
     RETURNING t.name`,
    [
      id,
      store.owner,
      DAILY_LIMITS.address,
      DAILY_LIMITS.owner,
      DAILY_LIMITS.total,
    ],
  );
  const workspace = reserved.rows[0] as { name: string } | undefined;
  if (!workspace) log.warn("Invitation email skipped at a daily limit.");
  return workspace?.name;
}

// Emails a saved invitation. A failed email never undoes the invitation.
export async function emailWorkspaceInvitation(invitation: {
  workspace: string;
  email: string;
  role: WorkspaceRole;
  inviteUrl: string;
  inviter?: string;
}) {
  try {
    const name = emailName(invitation.workspace);
    const inviter = invitation.inviter || "An administrator";
    await sendEmail({
      to: invitation.email,
      subject: `Join ${name} on Lux`,
      text: [
        `${inviter} invited you to join ${name} on Lux. Your role: ${workspaceRoleLabels[invitation.role].toLowerCase()}.`,
        `Join on Lux: ${invitation.inviteUrl}`,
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
