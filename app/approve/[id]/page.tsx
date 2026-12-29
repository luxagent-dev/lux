import "@cloudflare/kumo/styles/standalone";
import "../../../web/workspace.css";
import AuthProvider from "../../auth-provider";
import { requireIdentity } from "../../identity";
import { readActionApproval } from "../../../src/action-approvals";
import { requireActiveAccount } from "../../../src/customer-account";
import { csrf, logFailure } from "../../../src/hosted-api";
import { withApprovalStore } from "../../../src/issue-approver";
import { ActionApproval, MissingApproval } from "../../../web/action-approval";
export const dynamic = "force-dynamic";
export default async function Page({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  const { id } = await params;
  const identity = await requireIdentity(`/approve/${encodeURIComponent(id)}`);
  const { owner } = identity;
  const account = await requireActiveAccount(owner);
  let approval;
  try {
    approval = await withApprovalStore(identity, id, (store) =>
      readActionApproval(store, id),
    );
  } catch (error) {
    logFailure("An approval page could not open", error, { owner });
    return (
      <AuthProvider>
        <MissingApproval />
      </AuthProvider>
    );
  }
  let blocked: string | undefined;
  if (approval.state === "pending" && approval.action === "team.accept") {
    const invited = approval.facts.find(
      (fact) => fact.label === "Invited email",
    )?.value;
    const email = account.verifiedEmail?.toLowerCase();
    if (!invited || email !== invited)
      blocked = `Sign in with ${invited} to accept this invitation.`;
  }
  return (
    <AuthProvider>
      <ActionApproval
        id={approval.id}
        issue={approval.action === "issue.write"}
        title={approval.title}
        accessName={approval.accessName}
        facts={approval.facts}
        state={approval.state}
        durations={approval.durations}
        covers={approval.covers}
        csrf={csrf(owner)}
        blocked={blocked}
      />
    </AuthProvider>
  );
}
