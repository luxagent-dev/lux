import { evaluateRunCleanup } from "./run-cleanup.ts";
import type { Run, Evidence, Resource, Finding } from "./domain.ts";
import { runCost } from "./costs.ts";
import type { PostgresStore } from "./postgres.ts";
import { terminalRun } from "./run-transitions.ts";
import { evidenceExpired } from "./evidence-retention.ts";

type Timestamp = string | Date | null;
export interface DiagnosticWorker {
  state: string;
  attempt_id: string;
  machine_id: string | null;
  created_at: Timestamp;
  started_at: Timestamp;
  heartbeat_at: Timestamp;
  compute_stopped_at: Timestamp;
  expires_at: Timestamp;
  error: string | null;
}
interface Session {
  session_id: string;
  closed: boolean;
  phase: string | null;
}
interface Inputs {
  run: Run;
  worker: DiagnosticWorker | null;
  sessions: Session[];
  evidence: Evidence[];
  resources: Resource[];
  findings: Finding[];
  cost?: Awaited<ReturnType<typeof runCost>>;
  now?: number;
}
export interface DiagnosticIssue {
  code: string;
  message: string;
  evidenceId?: string;
}
export interface DiagnosticEntry {
  stage:
    | "queued"
    | "worker_started"
    | "worker_launch_requested"
    | "agent_started"
    | "evidence_saved"
    | "verification_started"
    | "run_ended"
    | "worker_stopped";
  at: string;
  evidenceId?: string;
}
const iso = (value: Timestamp | undefined) =>
  value ? new Date(value).toISOString() : null;

// Cleanup is derived from authoritative records, never from a successful UI label.
// queued + no allocation/session/resource -> not_started
// any creation, open session, live worker or outstanding resource -> pending
// terminal/blocked + every known allocation closed + no uncertain create -> confirmed
// A continuation with a new allocation returns to pending.
export function buildRunDiagnostics(input: Inputs) {
  const {
    run,
    worker,
    sessions,
    evidence,
    resources,
    findings,
    cost,
    now = Date.now(),
  } = input;
  const openSessions = sessions.filter((session) => !session.closed);
  const cleanup = evaluateRunCleanup(run, worker, sessions, resources);
  const untrackedSession = cleanup.untrackedSession;
  const pendingResources = resources.filter(
    (resource) => resource.state !== "complete",
  );
  const workerPending = !!worker && worker.state !== "retired";
  const uncertainSession = !!run.sessionCreating || untrackedSession;
  const cleanupPending = !cleanup.cleanupComplete;
  const neverStarted =
    run.state === "queued" &&
    !worker?.started_at &&
    !sessions.length &&
    !uncertainSession &&
    !resources.length;
  const cleanupState = cleanup.cleanupComplete
    ? ("confirmed" as const)
    : neverStarted
      ? ("not_started" as const)
      : ("pending" as const);
  const issues: DiagnosticIssue[] = [];
  if (run.state === "blocked" || run.state === "failed")
    issues.push({
      code: `run_${run.state}`,
      message:
        run.error ||
        run.stopReason ||
        (run.state === "blocked" ? "Run needs review." : "Run failed."),
    });
  if (worker?.error)
    issues.push({ code: "worker_error", message: worker.error });
  if (run.sessionCreating)
    issues.push({
      code: "session_creation_uncertain",
      message:
        "Provider session creation is unconfirmed. Reconciliation must finish before starting another session.",
    });
  if (untrackedSession)
    issues.push({
      code: "session_untracked",
      message: "A saved session has no cleanup confirmation.",
    });
  const heartbeatAt = iso(worker?.heartbeat_at);
  const workerStarted = iso(worker?.started_at);
  const heartbeatAgeMs = heartbeatAt
    ? Math.max(0, now - Date.parse(heartbeatAt))
    : null;
  // A heartbeat may wait for a long tool call; stale is a diagnostic, not a death assertion.
  if (
    worker &&
    ["active", "launching"].includes(worker.state) &&
    now - Date.parse(heartbeatAt || workerStarted || iso(worker.created_at)!) >
      120000
  )
    issues.push({
      code: "worker_heartbeat_stale",
      message:
        "No worker heartbeat for over two minutes. A long operation or lost worker may be responsible.",
    });
  if (
    workerPending &&
    worker?.expires_at &&
    new Date(worker.expires_at).getTime() <= now
  )
    issues.push({
      code: "worker_expired",
      message: "Worker allocation expired. Removal is awaiting confirmation.",
    });
  if ((terminalRun(run.state) || run.state === "blocked") && cleanupPending)
    issues.push({
      code: "cleanup_pending",
      message: "Cleanup remains unconfirmed.",
    });
  if (cost && (cost.status === "incomplete" || cost.meteringUnknown))
    issues.push({
      code: "cost_unknown",
      message: "Some usage is unavailable. The recorded cost is incomplete.",
    });
  const latest = new Map<string, Evidence>();
  for (const item of evidence)
    if (item.trace && !item.trace.fragmentOf)
      latest.set(item.trace.spanId, item);
  const failed = [...latest.values()]
    .filter((item) => item.trace?.status === "failed")
    .at(-1);
  if (failed)
    issues.push({
      code: "trace_failed",
      message: `${failed.trace!.name} failed.${failed.trace?.diagnostics?.error === "unavailable" ? " Provider supplied no error details in this item." : ""}`,
      evidenceId: failed.id,
    });
  const timeline: DiagnosticEntry[] = [{ stage: "queued", at: run.createdAt }];
  const add = (
    stage: DiagnosticEntry["stage"],
    at: Timestamp | undefined,
    evidenceId?: string,
  ) => {
    if (at)
      timeline.push({
        stage,
        at: iso(at)!,
        ...(evidenceId ? { evidenceId } : {}),
      });
  };
  if (cost)
    for (const attempt of cost.workerAttempts) {
      add("worker_started", attempt.startedAt);
      add("worker_stopped", attempt.stoppedAt);
    }
  if (!cost?.workerAttempts.length) {
    add("worker_launch_requested", worker?.started_at);
    add("worker_stopped", worker?.compute_stopped_at);
  }
  const firstSession = evidence.find((item) => item.trace?.type === "session");
  add(
    "agent_started",
    run.vanillaStartedAt ||
      (firstSession?.trace?.startedAt
        ? new Date(firstSession.trace.startedAt)
        : firstSession?.createdAt),
    firstSession?.id,
  );
  const firstEvidence = evidence.find((item) => item.kind !== "trace");
  add("evidence_saved", firstEvidence?.createdAt, firstEvidence?.id);
  const verification = evidence.find((item) => item.phase === "verify");
  add("verification_started", verification?.createdAt, verification?.id);
  add("run_ended", run.completedAt);
  timeline.sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
  return {
    runId: run.id,
    traceId: run.id.replaceAll("-", ""),
    state: run.state,
    phase: run.phase,
    issues,
    timeline,
    worker: worker
      ? {
          state: worker.state,
          error: worker.error,
          attemptId: worker.attempt_id,
          machineId: worker.machine_id,
          heartbeatAt,
          heartbeatAgeMs,
          expiresAt: iso(worker.expires_at),
        }
      : null,
    sessions: {
      total: sessions.length,
      open: openSessions.length,
      creationUncertain: uncertainSession,
    },
    cleanup: {
      state: cleanupState,
      workerPending,
      openSessions: openSessions.length,
      pendingResources: pendingResources.length,
      failedResources: resources.filter(
        (resource) => resource.state === "failed",
      ).length,
    },
    outcome: {
      confirmedFindings: findings.filter(
        (finding) => finding.status === "confirmed" && !finding.duplicateOf,
      ).length,
      suspectedFindings: findings.filter(
        (finding) => finding.status === "suspected" && !finding.duplicateOf,
      ).length,
    },
    cost: cost
      ? {
          currency: cost.currency,
          status: cost.status,
          estimatedMicros: cost.totalEstimatedMicros,
          budgetMicros: cost.budgetMicros,
          tokens: cost.tokens,
          unknown: cost.unknown,
        }
      : null,
    links: {
      run: `/api/v1/runs/${run.id}`,
      trace: `/api/v1/runs/${run.id}/trace`,
      cost: `/api/v1/runs/${run.id}/cost`,
      export: `/api/v1/runs/${run.id}/export`,
    },
  };
}
export type RunDiagnostics = ReturnType<typeof buildRunDiagnostics>;
// The evidence that buildRunDiagnostics can name: the first of each kind it
// looks for, and every entry of a step that failed at some point, because the
// step's last entry decides.
async function reportedEvidence(
  store: PostgresStore,
  runId: string,
): Promise<Evidence[]> {
  const { rows } = await store.query(
    `WITH saved AS MATERIALIZED (
       SELECT id,sequence,data->>'kind' IS DISTINCT FROM 'trace' AS observed,
         data->>'phase'='verify' AS verify,data->'trace'->>'type'='session' AS session,
         data->'trace'->>'status'='failed' AS failed,data->'trace'->>'spanId' AS span
       FROM lux_records WHERE owner=$1 AND kind='evidence' AND data->>'runId'=$2
     )
     SELECT data FROM lux_records WHERE owner=$1 AND kind='evidence'
     AND id=ANY(ARRAY(SELECT id FROM saved
       WHERE sequence=(SELECT min(sequence) FROM saved WHERE observed)
         OR sequence=(SELECT min(sequence) FROM saved WHERE verify)
         OR sequence=(SELECT min(sequence) FROM saved WHERE session)
         OR span IN (SELECT span FROM saved WHERE failed)))
     ORDER BY sequence`,
    [store.owner, runId],
  );
  return rows.length && (await evidenceExpired(store, runId))
    ? []
    : rows.map((row) => row.data);
}
export async function readRunDiagnostics(
  store: PostgresStore,
  run: Run,
  // A caller that also shows these passes its own read, so both share one.
  records?: Promise<
    Pick<Inputs, "evidence" | "resources" | "findings" | "cost">
  >,
) {
  const [worker, sessions, saved] = await Promise.all([
    store.query(
      "SELECT state,attempt_id,machine_id,created_at,started_at,heartbeat_at,compute_stopped_at,expires_at,error FROM lux_jobs WHERE owner=$1 AND run_id=$2",
      [store.owner, run.id],
    ),
    store.query(
      "SELECT session_id,closed,phase FROM lux_sessions WHERE owner=$1 AND run_id=$2 ORDER BY session_id",
      [store.owner, run.id],
    ),
    records ??
      Promise.all([
        reportedEvidence(store, run.id),
        store.forRun("resource", run.id),
        store.forRun("finding", run.id),
        runCost(store, run),
      ]).then(([evidence, resources, findings, cost]) => ({
        evidence,
        resources,
        findings,
        cost,
      })),
  ]);
  return buildRunDiagnostics({
    run,
    worker: worker.rows[0] || null,
    sessions: sessions.rows,
    ...saved,
  });
}
