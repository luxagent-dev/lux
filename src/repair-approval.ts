import { randomUUID } from "node:crypto";
import * as z from "zod";
import { approvalState } from "./action-approval-policy.ts";
import { ensure, type Run } from "./domain.ts";
import { expiredRun } from "./evidence-retention.ts";
import type { PostgresStore } from "./postgres.ts";
import { checkedRepair, saveRepairResult } from "./repair-github.ts";
import {
  forkApprover,
  forkCredit,
  forkSource,
  publishFork,
  StaleForkCandidate,
  type ForkPatch,
} from "./repair-fork.ts";
import { SETTLE_AFTER_MS } from "./repair-settle.ts";
import { repairBody, repairTitle } from "./repair-description.ts";
import { digest, openRecord, sealRecord } from "./secrets.ts";
import { requireWorkspacePolicy } from "./workspace-policy.ts";
import {
  currentWorkspaceRequest,
  requireWorkspaceGrant,
} from "./workspace-request.ts";

export const forkRequest = z.discriminatedUnion("action", [
  z
    .object({
      publisher: z.literal("lux-qa"),
      action: z.literal("prepare"),
      retry: z.literal(true).optional(),
    })
    .strict(),
  z
    .object({
      publisher: z.literal("lux-qa"),
      action: z.literal("review"),
      runId: z.uuid(),
    })
    .strict(),
  z
    .object({
      publisher: z.literal("lux-qa"),
      action: z.literal("publish"),
      runId: z.uuid(),
      approval: z.string().regex(/^[a-f0-9]{64}$/),
    })
    .strict(),
]);
type Review = Exclude<z.infer<typeof forkRequest>, { action: "prepare" }>;
const changed = "This fix changed or expired. Review it again.";
const occupied = "Publication is in progress. Check the fix again shortly.";
const binding = (owner: string, run: Run) =>
  JSON.stringify([
    owner,
    run.id,
    run.repair,
    run.execution,
    run.repairRequesterId,
  ]);

// Called only by the native artifact importer after its credential checks.
// Keep the candidate off the run, its exports and worker responses.
export async function stageRepair(
  store: PostgresStore,
  run: Run,
  raw: unknown,
) {
  const { plan, payload } = checkedRepair(run, raw);
  ensure(
    plan.fork &&
      run.execution === "openai_hosted" &&
      !plan.pullNumber &&
      plan.startSha === plan.baseSha &&
      /^[a-f0-9]{40}$/.test(plan.startSha),
    changed,
    409,
  );
  for (const file of payload.files) {
    const bytes = Buffer.from(file.content, "base64");
    ensure(
      !bytes.includes(0) && Buffer.from(bytes.toString("utf8")).equals(bytes),
      "Only UTF-8 text files can be reviewed.",
      409,
    );
  }
  const credit = await forkCredit(run);
  const saved = await store.get("run", run.id);
  ensure(
    ["running", "verifying"].includes(saved.state) &&
      Date.now() < saved.deadline &&
      saved.repair?.fork,
    changed,
    409,
  );
  await store.query(
    `INSERT INTO lux_repair_approvals(owner,run_id,source_run_id,artifact)
    VALUES($1,$2,$3,$4) ON CONFLICT DO NOTHING`,
    [
      store.owner,
      run.id,
      plan.fork.sourceRunId,
      sealRecord(
        JSON.stringify({ payload, credit }),
        binding(store.owner, saved),
      ),
    ],
  );
}

async function current(store: PostgresStore, findingId: string, runId: string) {
  const run = await store.get("run", runId);
  const plan = run.repair;
  ensure(
    plan?.fork &&
      plan.findingId === findingId &&
      run.state === "completed" &&
      !run.error &&
      !run.uncertainWrite &&
      !run.cleanupUnconfirmedAt &&
      !run.scheduled &&
      run.source === "web",
    changed,
    409,
  );
  const finding = await store.get("finding", findingId);
  // Other findings bump updatedAt. Bind the approval to the actual project
  // and public destination, including the original investigation and fix.
  const project = await store.get("project", finding.projectId);
  const source = await store.get("run", finding.runId);
  ensure(
    finding.runId === plan.fork.sourceRunId &&
      !finding.pullRequest &&
      !finding.duplicateOf &&
      ["confirmed", "suspected"].includes(finding.status) &&
      project.id === run.snapshot.project.id &&
      !run.snapshot.project.privateRepository &&
      forkSource(project, source) === plan.repository &&
      project.origin === run.snapshot.project.origin,
    changed,
    409,
  );
  const { rows } = await store.query(
    `SELECT a.*, CASE WHEN a.decided_at IS NOT NULL THEN 'approved' END AS decision
    FROM lux_repair_approvals a
    WHERE a.owner=$1 AND a.run_id=$2 AND a.source_run_id=$3
      AND a.run_id=(SELECT id FROM lux_records WHERE owner=$1 AND kind='run' AND data ? 'repair'
        AND data#>>'{repair,findingId}'=$4 ORDER BY sequence DESC LIMIT 1)
      AND NOT EXISTS(SELECT FROM lux_run_data_deletions WHERE owner=$1 AND run_id IN ($2,$3))
      AND NOT EXISTS(SELECT FROM lux_records r LEFT JOIN lux_evidence_retention p ON p.owner=r.owner
        WHERE r.owner=$1 AND r.kind='run' AND r.id IN ($2,$3) AND ${expiredRun})`,
    [store.owner, runId, finding.runId, findingId],
  );
  const row = rows[0];
  ensure(row, changed, 409);
  return { run, row };
}

// A retry may find the accepted PR even after the original review expired.
// Never use a retry to authorize a GitHub write on the previous attempt.
export async function recoverForkForRetry(
  store: PostgresStore,
  findingId: string,
) {
  const { rows } = await store.query(
    `SELECT r.id, a.request_hash FROM lux_records r
     JOIN lux_repair_approvals a ON a.owner=r.owner AND a.run_id=r.id
     WHERE r.owner=$1 AND r.kind='run' AND r.data#>>'{repair,findingId}'=$2
       AND r.data->>'repairPublishing'='true' AND a.used_at IS NULL
     ORDER BY r.sequence DESC LIMIT 1`,
    [store.owner, findingId],
  );
  const pending = rows[0];
  if (!pending) return;
  const result = await reviewFork(
    store,
    findingId,
    {
      action: "publish",
      publisher: "lux-qa",
      runId: pending.id,
      approval: pending.request_hash,
    },
    true,
  );
  if (result) return pending.id as string;
}

export async function reviewFork(
  store: PostgresStore,
  findingId: string,
  input: Review,
  retry = false,
) {
  const { actor, publisherId } = await forkApprover(store);
  const { run, row } = await current(store, findingId, input.runId);
  if (run.repairResult) {
    ensure(
      input.action === "publish" &&
        row.approver === actor &&
        row.request_hash === input.approval,
      changed,
      409,
    );
    return run.repairResult;
  }
  ensure(!row.approver || row.approver === actor, changed, 409);
  const readOnly = retry || approvalState(row) === "expired";
  if (readOnly)
    ensure(
      input.action === "publish" &&
        run.repairPublishing &&
        run.repairCommit &&
        row.approver === actor &&
        row.request_hash === input.approval &&
        String(row.publisher_id) === String(publisherId),
      changed,
      409,
    );
  const context = binding(store.owner, run);
  let candidate: Pick<ForkPatch, "payload" | "credit">;
  try {
    candidate = JSON.parse(openRecord(row.artifact, context));
  } catch {
    ensure(false, changed, 409);
  }
  const { payload, credit } = candidate;
  const patch: ForkPatch = { ...checkedRepair(run, payload), credit };
  const { plan, baseBranch } = patch;
  const preview = {
    repository: plan.repository,
    baseBranch,
    baseSha: plan.baseSha,
    branch: plan.branch,
    title: repairTitle(patch.payload.summary, plan.title),
    body: repairBody(plan, patch.payload, "{commit}", run.execution),
    credit,
    files: patch.payload.files,
    media: patch.payload.media,
    kind: patch.payload.kind,
  };
  const approval = digest(
    JSON.stringify([context, actor, publisherId, row.artifact, preview]),
  );
  if (input.action === "review") return { ...preview, approval };
  ensure(input.approval === approval, changed, 409);

  // Commit the decision before touching GitHub. A lost response can resume
  // only this actor's exact approval. Never hold the account lock over I/O.
  const lease = randomUUID();
  const signal = AbortSignal.timeout(45000);
  const key = [store.owner, run.id, lease];
  const claim = await store.transaction(async () => {
    await requireWorkspaceGrant(store);
    await requireWorkspacePolicy(
      store,
      currentWorkspaceRequest()!,
      "exportRoles",
    );
    const latest = await current(store, findingId, run.id);
    ensure(
      binding(store.owner, latest.run) === context &&
        latest.row.artifact === row.artifact &&
        latest.run.repairCommit === run.repairCommit &&
        latest.row.lease_until?.getTime() === row.lease_until?.getTime(),
      changed,
      409,
    );
    const claimed = await store.query(
      `UPDATE lux_repair_approvals SET approver=$4,publisher_id=$5,request_hash=$6,
      decided_at=coalesce(decided_at,now()),lease=$3,lease_until=now()+interval '90 seconds'
      WHERE owner=$1 AND run_id=$2 AND used_at IS NULL AND (expires_at>now() OR ($7 AND request_hash=$6 AND approver=$4 AND publisher_id=$5))
      AND (lease IS NULL OR lease_until<now()) AND (request_hash IS NULL OR request_hash=$6)`,
      [...key, actor, publisherId, approval, readOnly],
    );
    ensure(claimed.rowCount, occupied, 409);
    return latest.run;
  });
  try {
    const pr = await publishFork(
      claim,
      patch,
      publisherId,
      async (sha) => {
        await store.transaction(async () => {
          const held = await store.query(
            "SELECT FROM lux_repair_approvals WHERE owner=$1 AND run_id=$2 AND lease=$3 AND lease_until>now()",
            key,
          );
          ensure(held.rowCount, occupied, 409);
          await store.update("run", run.id, {
            repairPublishing: true,
            repairCommit: sha,
          });
        });
      },
      signal,
      readOnly ? 0 : row.expires_at.getTime(),
    );
    if (!pr) {
      // A timed-out request can still become visible. Leave the attempt
      // reserved until the same settling interval used by ordinary repairs.
      ensure(retry, changed, 409);
      ensure(
        row.lease_until &&
          row.lease_until.getTime() + SETTLE_AFTER_MS <= Date.now(),
        occupied,
        409,
      );
      await store.transaction(async () => {
        const retired = await store.query(
          `UPDATE lux_repair_approvals SET lease=NULL,artifact=NULL,expires_at=now()
           WHERE owner=$1 AND run_id=$2 AND lease=$3 AND lease_until>now() AND used_at IS NULL`,
          key,
        );
        ensure(retired.rowCount, occupied, 409);
        await store.update("run", run.id, { repairPublishing: false });
      });
      return;
    }
    return await store.transaction(async () => {
      const saved = await store.query(
        `UPDATE lux_repair_approvals SET used_at=now(),github_id=$4,pull_url=$5,artifact=NULL
        WHERE owner=$1 AND run_id=$2 AND lease=$3 AND lease_until>now()`,
        [...key, pr.id, pr.html_url],
      );
      ensure(saved.rowCount, occupied, 409);
      const result = await saveRepairResult(store, run, pr);
      const link = await store.query(
        `SELECT FROM lux_outcome_publications s JOIN lux_outcome_pulls p ON p.id=s.pull_id AND p.owner=s.owner
        WHERE s.owner=$1 AND s.run_id=$2 AND s.commit_sha=$3 AND p.github_id=$4
        AND s.finding_id=$5 AND s.discovery_run_id=$6`,
        [
          store.owner,
          run.id,
          result.commit,
          pr.id,
          findingId,
          plan.fork!.sourceRunId,
        ],
      );
      ensure(link.rowCount, changed, 409);
      await store.query(
        "UPDATE lux_repair_approvals SET lease=NULL WHERE owner=$1 AND run_id=$2 AND lease=$3",
        key,
      );
      return result;
    });
  } catch (error) {
    await store.query(
      `UPDATE lux_repair_approvals SET lease=NULL,lease_until=CASE WHEN $4 THEN $5 ELSE lease_until END,
         expires_at=CASE WHEN $6 THEN now() ELSE expires_at END,
         artifact=CASE WHEN $6 THEN NULL ELSE artifact END
       WHERE owner=$1 AND run_id=$2 AND lease=$3`,
      [...key, readOnly, row.lease_until, error instanceof StaleForkCandidate],
    );
    throw error;
  }
}
export type ForkPreview = Extract<
  Awaited<ReturnType<typeof reviewFork>>,
  { approval: string }
>;
