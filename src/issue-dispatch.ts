import { log } from "./operational-logs.ts";
import { ensure, UserError } from "./domain.ts";
import { PostgresStore, database } from "./postgres.ts";
import { previewIssue, runIssueAction } from "./issue-tracking.ts";
import {
  CompanySignInRequired,
  withSavedWorkspaceRequest,
} from "./workspace-request.ts";
import { claimTogether } from "./settled.ts";
import { workspacePolicy } from "./workspace-policy.ts";
import { recordWorkspaceAudit } from "./workspace-audit-events.ts";

type Job = {
  owner: string;
  finding_id: string;
  project_id: string;
  revision: string;
  attempts: number;
};

// Claim one at a time. A crashed dispatch leaves a lease; recovery goes
// through the same committed provider intent as an interactive retry.
// Issues of one account go one after another. A slow tracker holds up no other
// account, and three at once leave database connections for other work.
export async function deliverProjectIssues(
  limit: number,
  pool = database(),
  deadline = Infinity,
) {
  let delivered = 0;
  const claim = async (busy: string[]) => {
    if (Date.now() >= deadline) return;
    const { rows } = await pool.query<Job>(
      `UPDATE lux_issue_deliveries SET due=now()+interval '5 minutes',attempts=attempts+1
    WHERE (owner,finding_id)=(SELECT owner,finding_id FROM lux_issue_deliveries
    WHERE state='pending' AND due<=now() AND NOT owner=ANY($1::text[])
    ORDER BY due LIMIT 1 FOR UPDATE SKIP LOCKED)
    RETURNING owner,finding_id,project_id,revision,attempts`,
      [busy],
    );
    if (rows[0]) delivered++;
    return rows[0];
  };
  await claimTogether(limit, claim, (job) => deliver(job, pool), {
    group: (job) => job.owner,
    atOnce: 3,
  });
  return delivered;
}

async function deliver(job: Job, pool: ReturnType<typeof database>) {
  const store = new PostgresStore(job.owner, pool);
  let state = "skipped",
    skippedFor: "sso" | null = null;
  let actor = "";
  try {
    const route = (
      await store.query(
        "SELECT actor,mode FROM lux_issue_routes WHERE owner=$1 AND project_id=$2 AND revision=$3",
        [store.owner, job.project_id, job.revision],
      )
    ).rows[0];
    if (!route || route.mode === "manual") return;
    actor = route.actor;
    const f = await store.get("finding", job.finding_id);
    if (route.mode === "high" && !["critical", "high"].includes(f.severity))
      return;
    const p = await previewIssue(store, job.project_id, job.finding_id);
    if (
      !p.confirmed ||
      p.link ||
      !p.route.active ||
      p.route.revision !== job.revision
    )
      return;
    const authorize = async (confirmed: boolean) => {
      ensure(confirmed, "Automatic filing requires a confirmed finding.", 409);
      const { rowCount } = await store.query(
        "SELECT FROM lux_issue_deliveries WHERE owner=$1 AND finding_id=$2 AND state='pending'",
        [store.owner, job.finding_id],
      );
      ensure(rowCount, "Someone cleared this finding's request.", 409);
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
    const status = error instanceof UserError ? error.status : 500;
    state = [403, 404].includes(status) ? "skipped" : "failed";
    if (error instanceof CompanySignInRequired) skippedFor = "sso";
    if (status === 429 || status >= 500) {
      // Only an outage before a committed provider intent is safe to retry.
      const reserved = await store.query(
        `SELECT FROM lux_linear_creations WHERE owner=$1 AND finding_id=$2
         UNION ALL SELECT FROM lux_jira_creations WHERE owner=$1 AND finding_id=$2
         UNION ALL SELECT FROM lux_linear_links WHERE owner=$1 AND finding_id=$2
         UNION ALL SELECT FROM lux_jira_links WHERE owner=$1 AND finding_id=$2`,
        [store.owner, job.finding_id],
      );
      if (!reserved.rowCount && job.attempts < 4) state = "pending";
    }
    if (state !== "skipped")
      log.warn("Automatic issue delivery did not complete.", {
        state,
        status,
        attempts: job.attempts,
      });
  } finally {
    await store.transaction(async () => {
      await store.query(
        "UPDATE lux_issue_deliveries SET state=$3,skipped_for=$5,due=now()+interval '1 minute' * power(2,attempts-1) WHERE owner=$1 AND finding_id=$2 AND attempts=$4 AND state='pending'",
        [store.owner, job.finding_id, state, job.attempts, skippedFor],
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
}
