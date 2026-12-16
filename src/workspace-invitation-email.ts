import { emailAvailable, sendEmail } from "./email.ts";
import { log } from "./operational-logs.ts";
import type { PostgresStore } from "./postgres.ts";
import { workspaceRoleLabels, type WorkspaceRole } from "./workspace-roles.ts";

// Invitations can go to any address, so each limit covers every workspace.
// Canceled invitations count, or replacing them would reset the limit.
const DAILY_LIMITS = { address: 3, person: 20, total: 100 };

const oneLine = (value: string) => value.replace(/\s+/g, " ").trim();

// Emails a saved invitation. Returns false when the person inviting must share
// the link instead; a failed email never undoes the invitation.
export async function emailWorkspaceInvitation(
  store: PostgresStore,
  invitation: {
    email: string;
    role: WorkspaceRole;
    inviteUrl: string;
    createdBy: string;
    inviter?: string;
  },
) {
  if (!emailAvailable()) return false;
  try {
    const { rows } = await store.query(
      `SELECT count(*) FILTER (WHERE email=$1)::int AS address,
         count(*) FILTER (WHERE created_by=$2)::int AS person,
         count(*)::int AS total,
         (SELECT name FROM lux_workspaces WHERE owner=$3) AS workspace
       FROM lux_workspace_invitations WHERE created_at>now()-interval '1 day'`,
      [invitation.email, invitation.createdBy, store.owner],
    );
    const { address, person, total, workspace } = rows[0];
    if (
      address > DAILY_LIMITS.address ||
      person > DAILY_LIMITS.person ||
      total > DAILY_LIMITS.total
    ) {
      log.warn("Invitation email skipped at a daily limit.", {
        address,
        person,
        total,
      });
      return false;
    }
    const name = oneLine(workspace);
    const inviter = invitation.inviter || "An administrator";
    await sendEmail({
      to: invitation.email,
      subject: `Join ${name} on Lux`,
      text: [
        `${inviter} invited you to join ${name} on Lux. Your role: ${workspaceRoleLabels[invitation.role].toLowerCase()}.`,
        `Join ${name}: ${invitation.inviteUrl}`,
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
