import type { ReactNode } from "react";
import { AccountTitle } from "../../account-title.tsx";
import AuthPage from "../../auth-page";
import { look } from "../../homepage/account-look.ts";
import { Approval, approvalTitle } from "../../homepage/approval.tsx";
import { Mark } from "../../homepage/marks.tsx";
import { requireIdentity } from "../../identity";
import { readApprovalPage } from "../../../src/action-approvals";
import { requireActiveAccount } from "../../../src/customer-account";
import { csrf, logFailure } from "../../../src/hosted-api";
import { withApprovalStore } from "../../../src/issue-approver";

export const metadata = {
  title: "Approve a request",
  robots: { index: false },
};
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
  let mark: ReactNode;
  let title = "Request not found";
  let content = (
    <p className={look.note}>
      Check that you are signed in to the account the agent uses.
    </p>
  );
  try {
    const approval = await withApprovalStore(identity, id, (store) =>
      readApprovalPage(store, id),
    );
    let blocked: string | undefined;
    if (approval.action === "team.accept") {
      const invited = approval.facts.find(
        (fact) => fact.label === "Invited email",
      )?.value;
      if (!invited || account.verifiedEmail?.toLowerCase() !== invited)
        blocked = `Sign in with ${invited} to accept this invitation.`;
    }
    if (approval.action === "linear.disconnect")
      mark = <Mark id="linear" className={look.mark} />;
    title = approvalTitle(approval);
    content = (
      <Approval approval={approval} csrf={csrf(owner)} blocked={blocked} />
    );
  } catch (error) {
    logFailure("An approval page could not open", error, { owner });
  }
  return (
    <AuthPage signedIn>
      <div>
        {mark}
        <AccountTitle id="approval-title">{title}</AccountTitle>
        {content}
      </div>
    </AuthPage>
  );
}
