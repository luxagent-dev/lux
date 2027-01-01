import { prepareFinancialErasure } from "./run-attribution.ts";
import { randomUUID } from "node:crypto";
import { PostgresStore, database } from "./postgres.ts";
import { ensure, UserError } from "./domain.ts";
import { eachOwnerTogether } from "./settled.ts";
import type { Run } from "./domain.ts";
import { runFinished } from "./run-transitions.ts";
import { command } from "./hosted-runs.ts";
import { accountProvider } from "./account-openai.ts";
import { APIError } from "openai";
import { listRunEvidence, deleteEvidenceBatch } from "./evidence-bucket.ts";
import { runDataTables } from "./run-data-records.ts";
import { recordWorkspaceAudit } from "./workspace-audit-events.ts";
import { withExecutionSignal } from "./execution-scope.ts";
import type { AgentsAPI } from "./provider.ts";

type Deletion = {
  id: string;
  owner: string;
  run_id: string;
  state: "stopping" | "deleting" | "blocked" | "complete";
  phase: "artifacts" | "provider" | "records";
  record_step: number;
  provider_confirmed: string[];
  provider_total: number;
  attempts: number;
  lease_id: string;
  session_ids: string[];
};
export async function requestRunDataDeletion(
  store: PostgresStore,
  runId: string,
  actor: string,
  reason?: string,
) {
  return store.transaction(async () => {
    const previous = (
      await store.query(
        "SELECT id FROM lux_run_data_deletions WHERE owner=$1 AND run_id=$2",
        [store.owner, runId],
      )
    ).rows[0];
    if (previous) return previous;
    const run = await store.get("run", runId);
    const id = randomUUID();
    await store.query(
      "INSERT INTO lux_run_data_deletions(id,owner,run_id,requested_by,reason,state) VALUES($1,$2,$3,$4,$5,'stopping')",
      [id, store.owner, runId, actor, reason || null],
    );
    if (!runFinished(run)) await command(store, runId, "stop");
    store.noteAuditResource("run-data-deletion", id, "create");
    return { id };
  });
}
async function waitingForCleanup(store: PostgresStore, run: Run) {
  if (!runFinished(run) || run.sessionCreating || run.uncertainWrite)
    return "Waiting for the run to stop and reconcile uncertain work.";
  if (run.apiVault && run.apiVault.state !== "deleted")
    return "Credential vault cleanup is incomplete.";
  const row = (
    await store.query(
      `SELECT
 EXISTS(SELECT 1 FROM lux_jobs WHERE owner=$1 AND run_id=$2 AND state<>'retired') AS worker,
 EXISTS(SELECT 1 FROM lux_sessions WHERE owner=$1 AND run_id=$2 AND NOT closed) AS session,
 EXISTS(SELECT 1 FROM lux_records WHERE owner=$1 AND kind='resource' AND data->>'runId'=$2::text AND data->>'state'<>'complete') AS target,
 EXISTS(SELECT 1 FROM lux_rpc WHERE run_id=$2 AND state NOT IN ('done','rejected')) AS rpc,
 EXISTS(SELECT 1 FROM lux_funded_requests WHERE owner=$1 AND run_id=$2 AND state='pending') AS funded,
 EXISTS(SELECT 1 FROM lux_provider_resources WHERE owner=$1 AND run_id=$2 AND NOT closed) AS provider,
 EXISTS(SELECT 1 FROM lux_records WHERE kind='run' AND id=$2 AND owner<>$1) AS collision`,
      [store.owner, run.id],
    )
  ).rows[0];
  if (row.collision) return "The run identifier needs operator review.";
  if (row.target)
    return "Verify outstanding target cleanup before deleting run data.";
  if (row.worker || row.session || row.rpc || row.funded || row.provider)
    return "Waiting for worker, provider, and request cleanup to finish.";
  return null;
}
const SESSIONS_AT_ONCE = 8;
async function providerDeletion(api: AgentsAPI, id: string, deadline: number) {
  try {
    await withExecutionSignal(
      AbortSignal.timeout(Math.max(1, deadline - Date.now())),
      () => api.delete(id),
    );
  } catch (error) {
    if (!(error instanceof APIError) || error.status !== 404) throw error;
  }
}
async function advance(store: PostgresStore, job: Deletion, deadline: number) {
  const run = await store.get("run", job.run_id);
  const wait = await waitingForCleanup(store, run);
  if (wait) {
    await store.query(
      "UPDATE lux_run_data_deletions SET state='stopping',last_error=$3,next_attempt_at=now()+interval '30 seconds' WHERE owner=$1 AND id=$2",
      [store.owner, job.id, wait],
    );
    return "waiting" as const;
  }
  if (job.state === "stopping") {
    await prepareFinancialErasure(store, run);
    const recorded = (
      await store.query(
        "SELECT session_id FROM lux_sessions WHERE owner=$1 AND run_id=$2 ORDER BY session_id LIMIT 501",
        [store.owner, run.id],
      )
    ).rows.map((row) => row.session_id as string);
    const sessions = [
      ...new Set(
        [
          ...recorded,
          run.sessionId,
          run.explorerSessionId,
          ...run.verifierSessionIds,
        ].filter((id): id is string => !!id),
      ),
    ].sort();
    ensure(
      sessions.length <= 500,
      "Too many provider sessions need operator review.",
      409,
    );
    await store.query(
      "UPDATE lux_run_data_deletions SET state='deleting',deletion_started_at=COALESCE(deletion_started_at,now()),session_ids=$3,provider_total=$4,last_error=NULL WHERE owner=$1 AND id=$2",
      [store.owner, job.id, sessions, sessions.length],
    );
    return;
  }
  if (job.phase === "artifacts") {
    const page = await listRunEvidence(
      store.owner,
      run.id,
      100,
      null,
      deadline,
    );
    if (page.rows.length) {
      const result = await deleteEvidenceBatch(
        store.owner,
        page.rows,
        deadline,
      );
      await store.query(
        "UPDATE lux_run_data_deletions SET artifacts_deleted=artifacts_deleted+$3 WHERE owner=$1 AND id=$2",
        [store.owner, job.id, result.confirmed.size],
      );
      if (result.rejected.length) {
        await failDeletion(
          store,
          job,
          "Object storage has not confirmed every deletion.",
        );
        return "retry" as const;
      }
      return;
    }
    await store.query(
      "UPDATE lux_run_data_deletions SET phase='provider' WHERE owner=$1 AND id=$2",
      [store.owner, job.id],
    );
    return;
  }
  if (job.phase === "provider") {
    const ids = job.session_ids
      .filter((id) => !job.provider_confirmed.includes(id))
      .slice(0, SESSIONS_AT_ONCE);
    if (ids.length) {
      const api = await accountProvider(store, true, run);
      api.observe = undefined;
      const results = await Promise.allSettled(
        ids.map((id) => providerDeletion(api, id, deadline)),
      );
      const confirmed = ids.filter(
        (_, index) => results[index]!.status === "fulfilled",
      );
      if (confirmed.length) {
        await store.query(
          "UPDATE lux_run_data_deletions SET provider_confirmed=provider_confirmed||$3::text[],attempts=0 WHERE owner=$1 AND id=$2",
          [store.owner, job.id, confirmed],
        );
      }
      const failed = results.find((result) => result.status === "rejected");
      if (failed) {
        await failDeletion(store, job, deletionFailure(failed.reason));
        return "retry" as const;
      }
      return;
    }
    // The old prepaid adapter uses store:false. Its local encrypted conversation
    // is erased while settled payment facts keep their stable foreign keys.
    await store.query(
      "UPDATE lux_funded_sessions SET value='' WHERE owner=$1 AND run_id=$2 AND value<>''",
      [store.owner, run.id],
    );
    await store.query(
      "UPDATE lux_run_data_deletions SET phase='records' WHERE owner=$1 AND id=$2",
      [store.owner, job.id],
    );
    return;
  }
  const findings = (
    await store.query(
      "SELECT id FROM lux_records WHERE owner=$1 AND kind='finding' AND data->>'runId'=$2::text",
      [store.owner, run.id],
    )
  ).rows.map((row) => row.id as string);
  for (
    let index = job.record_step;
    index < runDataTables.length && Date.now() < deadline;
    index++
  ) {
    const [table, predicate] = runDataTables[index]!;
    const removeBatch = (name: string) =>
      store.query(
        `DELETE FROM ${name} WHERE ctid=ANY(ARRAY(SELECT ctid FROM ${name} WHERE ${predicate} AND $1::text IS NOT NULL AND $2::text IS NOT NULL AND $3::uuid[] IS NOT NULL AND $4::text[] IS NOT NULL LIMIT 100))`,
        [store.owner, run.id, findings, job.session_ids],
      );
    // Keep persisted step numbers stable across releases.
    let removed = await removeBatch(table);
    if (table === "lux_jira_links" && !removed.rowCount)
      removed = await removeBatch("lux_jira_creations");
    await store.query(
      "UPDATE lux_run_data_deletions SET records_deleted=records_deleted+$3,record_step=$4 WHERE owner=$1 AND id=$2",
      [
        store.owner,
        job.id,
        removed.rowCount || 0,
        removed.rowCount ? index : index + 1,
      ],
    );
    if (removed.rowCount) return;
    if (table === "lux_records") {
      // A dispatch can have recorded this occurrence just before the start.
      // Never remove the agent's next wait or a manual run's pending schedule.
      if (run.scheduled) {
        const agent = run.snapshot.agent;
        await store.query(
          "DELETE FROM lux_schedule_waits WHERE owner=$1 AND agent_id=$2 AND due_at=$3",
          [
            store.owner,
            run.agentId,
            agent.scheduleWaitingSince ?? agent.nextRunAt,
          ],
        );
      }
      const erased = await store.query(
        "DELETE FROM lux_records WHERE owner=$1 AND kind='run' AND id=$2",
        [store.owner, run.id],
      );
      await store.query(
        "UPDATE lux_run_data_deletions SET records_deleted=records_deleted+$3 WHERE owner=$1 AND id=$2",
        [store.owner, job.id, erased.rowCount || 0],
      );
      await finish(store, job);
      return;
    }
  }
}

async function finish(store: PostgresStore, job: Deletion) {
  await store.query(
    "UPDATE lux_run_data_deletions SET state='complete',completed_at=now(),last_error=NULL WHERE owner=$1 AND id=$2",
    [store.owner, job.id],
  );
  await recordWorkspaceAudit(store, {
    actor: "system:data-deletion",
    action: "workspace.run.data.deleted",
    resourceId: job.run_id,
  });
}
export async function processRunDataDeletions(
  limit = 1,
  deadline = Date.now() + 5000,
) {
  ensure(
    Number.isInteger(limit) && limit >= 1 && limit <= 5,
    "Process one to five deletion jobs.",
  );
  const jobs = await database().query(
    `UPDATE lux_run_data_deletions SET lease_id=gen_random_uuid(),lease_until=now()+interval '30 seconds'
 WHERE id IN (SELECT id FROM lux_run_data_deletions WHERE state IN ('stopping','deleting') AND next_attempt_at<=now() AND (lease_until IS NULL OR lease_until<now()) ORDER BY next_attempt_at,sequence LIMIT $1 FOR UPDATE SKIP LOCKED) RETURNING *`,
    [limit],
  );
  let processed = 0;
  const erase = async (claimed: (typeof jobs.rows)[number]) => {
    const store = new PostgresStore(claimed.owner);
    try {
      for (let step = 0; step < 6 && Date.now() < deadline; step++) {
        const again = await store.transaction(async () => {
          const job = (
            await store.query(
              "SELECT * FROM lux_run_data_deletions WHERE owner=$1 AND id=$2 AND lease_id=$3 FOR UPDATE",
              [store.owner, claimed.id, claimed.lease_id],
            )
          ).rows[0] as Deletion | undefined;
          if (!job || job.state === "complete" || job.state === "blocked")
            return false;
          const outcome = await advance(store, job, deadline);
          if (outcome === "retry") return false;
          const updated = await store.query(
            "UPDATE lux_run_data_deletions SET attempts=0,last_error=CASE WHEN state='stopping' THEN last_error ELSE NULL END,updated_at=now(),next_attempt_at=CASE WHEN state='stopping' THEN next_attempt_at ELSE now() END WHERE owner=$1 AND id=$2 AND lease_id=$3 RETURNING state",
            [store.owner, job.id, job.lease_id],
          );
          return outcome !== "waiting" && updated.rows[0]?.state !== "complete";
        });
        if (!again) break;
      }
    } catch (error) {
      const message = deletionFailure(error);
      await store.transaction(() =>
        failDeletion(store, claimed as Deletion, message),
      );
    } finally {
      await store.query(
        "UPDATE lux_run_data_deletions SET lease_id=NULL,lease_until=NULL WHERE owner=$1 AND id=$2 AND lease_id=$3",
        [store.owner, claimed.id, claimed.lease_id],
      );
    }
    processed++;
  };
  // Each waits for storage and its provider.
  await eachOwnerTogether(jobs.rows, deadline, erase);
  return processed;
}

const deletionFailure = (error: unknown) =>
  error instanceof UserError
    ? error.message
    : error instanceof APIError
      ? `Provider deletion failed (HTTP ${error.status || "unknown"}). Check the original billing key and retry.`
      : "Deletion is incomplete. Check storage and provider access, then retry.";
async function failDeletion(
  store: PostgresStore,
  job: Deletion,
  message: string,
) {
  await store.query(
    "UPDATE lux_run_data_deletions SET attempts=attempts+1,state=CASE WHEN attempts+1>=5 THEN 'blocked' ELSE state END,last_error=$4,lease_id=NULL,lease_until=NULL,next_attempt_at=now()+make_interval(secs=>LEAST(3600,30*power(2,attempts)::int)),updated_at=now() WHERE owner=$1 AND id=$2 AND lease_id=$3",
    [store.owner, job.id, job.lease_id, message.slice(0, 500)],
  );
}
