import { ensure, UserError } from "./domain.ts";
import { PostgresStore, database } from "./postgres.ts";
import { previewIssue, runIssueAction } from "./issue-tracking.ts";
import { withSavedWorkspaceRequest } from "./workspace-request.ts";
import { workspacePolicy } from "./workspace-policy.ts";
import { recordWorkspaceAudit } from "./workspace-audit-events.ts";

// Claim one at a time. A crashed dispatch leaves a lease; recovery goes
// through the same committed provider intent as an interactive retry.
export async function deliverProjectIssue(pool = database()) {
  const { rows } =
    await pool.query(`UPDATE lux_issue_deliveries SET due=now()+interval '5 minutes'
    WHERE (owner,finding_id)=(SELECT owner,finding_id FROM lux_issue_deliveries
    WHERE state='pending' AND due<=now() ORDER BY due LIMIT 1 FOR UPDATE SKIP LOCKED)
    RETURNING owner,finding_id,project_id,revision`);
  const job = rows[0];
  if (!job) return false;
  const store = new PostgresStore(job.owner, pool);
  let state = "skipped";
  let actor = "";
  try {
    const route = (
      await store.query(
        "SELECT actor,mode FROM lux_issue_routes WHERE owner=$1 AND project_id=$2 AND revision=$3",
        [store.owner, job.project_id, job.revision],
      )
    ).rows[0];
    if (!route || route.mode === "manual") return true;
    actor = route.actor;
    const f = await store.get("finding", job.finding_id);
    if (route.mode === "high" && !["critical", "high"].includes(f.severity))
      return true;
    const p = await previewIssue(store, job.project_id, job.finding_id);
    if (p.link || !p.route.active || p.route.revision !== job.revision)
      return true;
    const authorize = async () => {
      const policy = await workspacePolicy(store);
      ensure(
        policy.exportRoles.includes("admin"),
        "Issue export disabled.",
        403,
      );
      const finding = await store.get("finding", job.finding_id);
      ensure(
        route.mode === "all" || ["critical", "high"].includes(finding.severity),
        "Finding no longer matches.",
        409,
      );
    };
    await withSavedWorkspaceRequest(
      store,
      {
        actor,
        owner: store.owner,
        company: store.owner.startsWith("workspace:"),
        method: "PUT",
        path: `/api/projects/${job.project_id}/issue-tracking`,
        scopes: ["credentials"],
        delegatedScopes: ["credentials"],
      },
      () =>
        runIssueAction(
          store,
          job.project_id,
          { findingId: job.finding_id, preview: p.preview },
          authorize,
        ),
    );
    state = "linked";
  } catch (error) {
    state =
      error instanceof UserError && [403, 404].includes(error.status)
        ? "skipped"
        : "failed";
  } finally {
    await store.transaction(async () => {
      await store.query(
        "UPDATE lux_issue_deliveries SET state=$3 WHERE owner=$1 AND finding_id=$2",
        [store.owner, job.finding_id, state],
      );
      if (actor && store.owner.startsWith("workspace:"))
        await recordWorkspaceAudit(store, {
          actor,
          action: "issue.automatic." + state,
          resourceId: job.finding_id,
          outcome: state === "linked" ? "succeeded" : "denied",
        });
    });
  }
  return true;
}
