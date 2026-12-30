import { projectRepository } from "./repository-address.ts";
import { currentWorkspaceRequest } from "./workspace-request.ts";
import {
  reviewPublications,
  matchesPublication,
  type PublishedPull,
} from "./review-publications.ts";
import { randomUUID } from "node:crypto";
import {
  findingFixRequestStatus,
  fixRequestStatus,
  type FixRequestStatus,
} from "./fix-request-status.ts";
import { ensure } from "./domain.ts";
import type { Finding, FixRequest, Run } from "./domain.ts";
import { enqueue } from "./hosted-runs.ts";
import { log, withLogContext } from "./operational-logs.ts";
import { database, PostgresStore } from "./postgres.ts";
import { getFindingWorkflow, updateFindingQueue } from "./finding-queue.ts";

// A person marks a finding fixed. Lux then confirms it with a fix check, either
// after the next production deploy or when someone asks for a check now.
//
// The finding stores only the request. Its status comes from the newest fix
// check run that started after the request:
//
//   no request ──mark fixed──▶ waiting_for_deploy
//   waiting_for_deploy ──deploy or check now──▶ checking   (a check run exists)
//   checking ──run completes "fixed"──▶ passed        (settled; moves to done)
//   checking ──run completes "still failing"──▶ still_broken (settled)
//   checking ──run stops, fails, or is uncertain──▶ check_failed (settled)
//   waiting_for_deploy or checking ──undo──▶ no request
//   any settled status ──mark fixed──▶ a new request
//
// Each request gets at most one automatic check, which bounds deploy spending.

// Most findings a deploy can check. Each check is a paid run.
export const DEPLOY_FIX_CHECK_LIMIT = 5;

async function checkRuns(store: PostgresStore, findingId: string) {
  const result = await store.query(
    `SELECT data FROM lux_records WHERE owner=$1 AND kind='run'
     AND COALESCE(data->'nativeCheck'->>'findingId',data->'fixCheck'->>'findingId')=$2
     ORDER BY sequence DESC LIMIT 20`,
    [store.owner, findingId],
  );
  return result.rows.map((row) => row.data as Run);
}

// The status the finding page shows. Undefined without a request.
export async function findingFixStatus(store: PostgresStore, finding: Finding) {
  if (!finding.fixRequest) return undefined;
  return findingFixRequestStatus(
    finding.fixRequest,
    finding.fixRequest.settledAt ? [] : await checkRuns(store, finding.id),
    finding.id,
  );
}

// Whether a successful production deploy of the project starts fix checks.
export async function projectWatchesDeploys(
  store: PostgresStore,
  projectId: string,
) {
  const result = await store.query(
    `SELECT 1 FROM lux_deployment_rules r JOIN lux_records a
       ON a.owner=r.owner AND a.kind='agent' AND a.id::text=r.agent_id::text
     WHERE r.owner=$1 AND r.enabled AND r.environment='production' AND a.data->>'projectId'=$2 LIMIT 1`,
    [store.owner, projectId],
  );
  return !!result.rowCount;
}

async function openState(store: PostgresStore, finding: Finding) {
  const { states } = await getFindingWorkflow(store);
  const key = finding.queueState || "triage";
  const state = states.find((item) => item.key === key) || states[0]!;
  return { states, state };
}

type StartFixCheck = (
  store: PostgresStore,
  finding: Finding,
) => Promise<unknown>;

export async function startFixCheck(store: PostgresStore, finding: Finding) {
  const source = await store.get("run", finding.runId);
  return enqueue(store, source.agentId, false, finding.id, "api");
}

// Only a confirmed merge of the recorded revision can schedule a check.
// The workspace lock serializes the decision with webhook retries. Keep the
// receipt on the publication run, even if someone later cancels the check.
export async function verifyMergedPull(
  store: PostgresStore,
  repository: string,
  pull: PublishedPull,
  start: StartFixCheck = startFixCheck,
) {
  return store.transaction(async () => {
    const publication = (
      await reviewPublications(store, repository, [pull.number])
    ).get(pull.number);
    if (
      !publication ||
      !matchesPublication(publication, pull) ||
      publication.commit_sha !== pull.head.sha ||
      publication.attempted
    )
      return;
    const context = currentWorkspaceRequest();
    const id = publication.finding_id;
    const finding = await store.get("finding", id);
    const eligible =
      !finding.duplicateOf &&
      !finding.pullRequest &&
      ["confirmed", "suspected"].includes(finding.status) &&
      (await openState(store, finding)).state.category === "open" &&
      (await findingFixStatus(store, finding))?.state !== "checking";
    let verification: NonNullable<Run["mergeVerification"]> = "unavailable";
    if (eligible) {
      const now = new Date().toISOString();
      const mayRun = !context || context.scopes.includes("run");
      const wait =
        mayRun &&
        !finding.sourceCode?.length &&
        (await projectWatchesDeploys(store, finding.projectId)) &&
        !projectRepository(await store.get("project", finding.projectId));
      const fixRequest: FixRequest = {
        requestedAt: now,
        requestedBy: context?.actor || "lux",
        ...(wait
          ? {
              mergedRepository: repository.toLowerCase(),
              mergeCommit: pull.merge_commit_sha ?? undefined,
            }
          : { autoCheckedAt: now }),
        mergedRevision: pull.head.sha,
      };
      const current = await store.update("finding", id, { fixRequest });
      await recordActivity(store, id, fixRequest.requestedBy, "fix_requested");
      if (wait) verification = "waiting_for_deploy";
      else {
        try {
          ensure(mayRun, "Run access is required for verification.", 403);
          await store.savepoint(() => start(store, current));
          verification = "started";
        } catch (error) {
          log.error("Verification after merge did not start.", id, error);
          await store.update("finding", id, {
            fixRequest: { ...fixRequest, checkUnavailable: true },
          });
        }
      }
    }
    await store.update("run", publication.run_id, {
      mergeVerification: verification,
    });
    return verification;
  });
}

// Marks a finding fixed. Repeating the request while it is unsettled changes
// nothing. With checkNow, it also starts a check unless one is running.
export async function markFindingFixed(
  store: PostgresStore,
  id: string,
  actor: string,
  checkNow = false,
  start: StartFixCheck = startFixCheck,
) {
  return store.transaction(async () => {
    const finding = await store.get("finding", id);
    ensure(
      !finding.duplicateOf,
      "Mark the original finding fixed instead of this duplicate.",
      409,
    );
    ensure(
      ["confirmed", "suspected"].includes(finding.status),
      "Only confirmed or suspected findings can be marked fixed.",
      409,
    );
    // A production deploy says nothing about an unmerged pull request. The next
    // preview check tests this finding again.
    ensure(
      !finding.pullRequest || checkNow,
      "Push the fix to the pull request. Lux checks this finding again on the next preview.",
      409,
    );
    const { state } = await openState(store, finding);
    ensure(
      state.category === "open",
      "Reopen this finding before you mark it fixed.",
      409,
    );
    let current = finding;
    if (!finding.fixRequest?.requestedAt || finding.fixRequest.settledAt) {
      const fixRequest: FixRequest = {
        requestedAt: new Date().toISOString(),
        requestedBy: actor,
      };
      current = await store.update("finding", id, { fixRequest });
      await recordActivity(store, id, actor, "fix_requested");
    }
    if (checkNow) {
      const status = fixRequestStatus(
        current.fixRequest!,
        await checkRuns(store, id),
        id,
      );
      ensure(
        status.state !== "checking",
        "A fix check is already running.",
        409,
      );
      await start(store, current);
    }
    return {
      finding: current,
      fixStatus: await findingFixStatus(store, current),
    };
  });
}

export async function cancelFixRequest(
  store: PostgresStore,
  id: string,
  actor: string,
) {
  return store.transaction(async () => {
    const finding = await store.get("finding", id);
    if (!finding.fixRequest?.requestedAt || finding.fixRequest.settledAt)
      return { finding, fixStatus: await findingFixStatus(store, finding) };
    const updated = await store.update("finding", id, {
      fixRequest: undefined,
    });
    await recordActivity(store, id, actor, "fix_request_canceled");
    return { finding: updated, fixStatus: undefined };
  });
}

// Starts one fix check for each waiting request on a project after a
// successful production deploy. A request is checked automatically only once.
export async function checkFixesAfterDeploy(
  store: PostgresStore,
  projectId: string,
  deploymentId: string,
  start: StartFixCheck = startFixCheck,
  deployment?: {
    repository: string;
    includes: (commit: string, requestedAt: string) => Promise<boolean>;
  },
) {
  const waiting = (
    await store.query(
      `SELECT data FROM lux_records WHERE owner=$1 AND kind='finding'
       AND data ? 'fixRequest' AND NOT (data->'fixRequest' ? 'settledAt')
       AND NOT (data->'fixRequest' ? 'autoCheckedAt') AND data->>'projectId'=$2
       AND NOT data ? 'pullRequest'
       AND (NOT (data->'fixRequest' ? 'mergedRevision') OR data#>>'{fixRequest,mergedRepository}'=$4)
       ORDER BY data#>>'{fixRequest,requestedAt}' LIMIT $3`,
      [
        store.owner,
        projectId,
        DEPLOY_FIX_CHECK_LIMIT,
        deployment?.repository.toLowerCase(),
      ],
    )
  ).rows.map((row) => row.data as Finding);
  const started: string[] = [];
  for (const candidate of waiting) {
    const request = candidate.fixRequest!;
    try {
      // A squash merge has a different commit from the published head.
      // Check GitHub outside the workspace lock, then re-read under it.
      if (
        request.mergedRevision &&
        (!request.mergeCommit ||
          !(await deployment?.includes(
            request.mergeCommit,
            request.requestedAt,
          )))
      )
        continue;
      await store.transaction(async () => {
        const finding = await store.get("finding", candidate.id);
        const current = finding.fixRequest;
        if (
          !current ||
          current.requestedAt !== request.requestedAt ||
          current.mergeCommit !== request.mergeCommit ||
          current.autoCheckedAt ||
          current.checkUnavailable ||
          current.settledAt ||
          finding.pullRequest ||
          finding.projectId !== projectId ||
          finding.duplicateOf ||
          (await findingFixStatus(store, finding))?.state !==
            "waiting_for_deploy" ||
          (await openState(store, finding)).state.category !== "open"
        )
          return;
        await start(store, finding);
        await store.update("finding", finding.id, {
          fixRequest: {
            ...current,
            autoCheckedAt: new Date().toISOString(),
            deploymentId,
          },
        });
        started.push(finding.id);
      });
    } catch (error) {
      // The request stays waiting. A person can still choose Check now.
      log.error("A fix check after deploy did not start.", candidate.id, error);
    }
  }
  return started;
}

// Settles a request whose check finished. A confirmed fix moves the finding
// to the workflow's first done state; other results leave its state alone.
export async function settleFixRequest(store: PostgresStore, id: string) {
  return store.transaction(async () => {
    const finding = await store.get("finding", id);
    const request = finding.fixRequest;
    if (!request || request.settledAt) return undefined;
    const status = fixRequestStatus(request, await checkRuns(store, id), id);
    if (status.state === "waiting_for_deploy" || status.state === "checking")
      return undefined;
    const { states, state } = await openState(store, finding);
    const done = states.find((item) => item.category === "done");
    if (status.state === "passed" && state.category === "open" && done)
      await updateFindingQueue(store, id, "lux", { state: done.key });
    await store.update("finding", id, {
      fixRequest: {
        ...request,
        settledAt: status.checkedAt,
        outcome: status.state,
        runId: status.runId,
      },
    });
    return status;
  });
}

// Requests whose check may have finished, oldest first. Uses the
// lux_findings_fix_request partial index.
// `settled` runs after each settlement commits, for work outside Lux such as
// reporting to a linked tracker. Its failure does not undo the settlement.
export async function settleFixRequests(
  limit = 20,
  settled?: (
    store: PostgresStore,
    findingId: string,
    status: FixRequestStatus,
  ) => Promise<void>,
) {
  const rows = (
    await database().query(
      `SELECT f.owner,f.id FROM lux_records f
       WHERE f.kind='finding' AND f.data ? 'fixRequest'
         AND NOT (f.data->'fixRequest' ? 'settledAt')
         AND EXISTS (SELECT 1 FROM lux_records r WHERE r.owner=f.owner AND r.kind='run'
           AND COALESCE(r.data->'nativeCheck'->>'findingId',r.data->'fixCheck'->>'findingId')=f.id::text
           AND r.data->>'state' IN ('completed','stopped','failed')
           AND r.data->>'createdAt' >= f.data#>>'{fixRequest,requestedAt}')
       ORDER BY f.data#>>'{fixRequest,requestedAt}' LIMIT $1`,
      [limit],
    )
  ).rows as { owner: string; id: string }[];
  for (const row of rows)
    await withLogContext({ owner: row.owner }, async () => {
      const store = new PostgresStore(row.owner);
      const status = await settleFixRequest(store, row.id).catch((error) => {
        log.error(
          "A fix request needs another settlement attempt.",
          row.id,
          error,
        );
        return undefined;
      });
      if (status && settled)
        await settled(store, row.id, status).catch((error) =>
          log.error("A settled fix check was not reported.", row.id, error),
        );
    });
  return rows.length;
}

async function recordActivity(
  store: PostgresStore,
  findingId: string,
  actor: string,
  kind: "fix_requested" | "fix_request_canceled",
) {
  await store.query(
    `INSERT INTO lux_finding_activity(owner,id,finding_id,actor_user_id,kind,from_value,to_value,reason)
     VALUES($1,$2,$3,$4,$5,'null'::jsonb,'null'::jsonb,NULL)`,
    [store.owner, randomUUID(), findingId, actor, kind],
  );
}
