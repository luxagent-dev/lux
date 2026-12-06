import { auth } from "@clerk/nextjs/server";
import "@cloudflare/kumo/styles/standalone";
import "../../../web/workspace.css";
import AuthProvider from "../../auth-provider";
import { appOrigin } from "../../../src/agent-oauth";
import { readActionApproval } from "../../../src/action-approvals";
import {
  requireActiveAccount,
  verifiedAccountEmail,
} from "../../../src/customer-account";
import { csrf } from "../../../src/hosted-api";
import { PostgresStore } from "../../../src/postgres";
import { ActionApproval, MissingApproval } from "../../../web/action-approval";
export const dynamic = "force-dynamic";
export default async function Page({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  const { id } = await params;
  const session = await auth();
  if (!session.userId)
    return session.redirectToSignIn({
      returnBackUrl: `${appOrigin()}/approve/${encodeURIComponent(id)}`,
    });
  const owner = `clerk:${session.userId}`;
  await requireActiveAccount(owner);
  let approval;
  try {
    approval = await readActionApproval(new PostgresStore(owner), id);
  } catch {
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
    const email = (await verifiedAccountEmail(owner))?.toLowerCase();
    if (!invited || email !== invited)
      blocked = `Sign in with ${invited} to accept this invitation.`;
  }
  return (
    <AuthProvider>
      <ActionApproval
        id={approval.id}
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
