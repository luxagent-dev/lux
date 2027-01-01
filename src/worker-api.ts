import { MAX_EVIDENCE_BYTES } from "./evidence-bucket.ts";
import {
  RUN_SCREENSHOT_BUDGET_BYTES,
  SCREENSHOT_BUDGET_MESSAGE,
} from "./screenshot-budget.ts";
import { invalidateProviderKey } from "./provider-key-storage.ts";
import { currentModel, modelProvider } from "./models.ts";
import { toolCallPhase } from "./tools.ts";
import { runFinished } from "./run-transitions.ts";
import { nativeExecution } from "./native-execution.ts";
import { nativeBrowserAuthorization } from "./native-browser-access.ts";
import { receiveOperationalLogs } from "./operational-log-ingest.ts";
import { withLogContext, currentLogContext } from "./operational-logs.ts";
import { describeRequest, observe } from "./observability.ts";
import { repairPublisher, publishRepair } from "./repair-github.ts";
import { knownFindingsSchema, verdictSchema } from "./finding-history.ts";
import { MAX_RUN_SESSIONS, runLimits, runCostLimit } from "./run-limits.ts";
import {
  redactEvidence,
  redactRecord,
  redactToolResult,
} from "./finding-report.ts";
import { runApiTokens } from "./api-credentials.ts";
import { readLogin } from "./login-credentials.ts";
import * as z from "zod";
import {
  ensure,
  canSendRunInput,
  redact,
  checkAssertion,
  evaluateAssertion,
  UserError,
  inScope,
} from "./domain.ts";
import { matchingFixEvidence } from "./fix-check.ts";
import { runsUntrustedCode } from "./domain.ts";
import type { Records, RecordBase, Run } from "./domain.ts";
import { PostgresStore, database } from "./postgres.ts";
import type { StagedEvidence } from "./storage.ts";
import { digest, seal, unseal } from "./secrets.ts";
import { jsonBody } from "./hosted-api.ts";
import { Runner } from "./runner.ts";
import { AgentsAPI } from "./provider.ts";
import type { ToolResult } from "./provider.ts";
import "./tools.ts";
import { APIError, APIConnectionTimeoutError } from "openai";
import { workerRecords, runPatch } from "./worker-records.ts";
import { accountProvider, providerError } from "./account-openai.ts";
import { WORKER_PROTOCOL } from "./worker-protocol.ts";
import { softwareSecretName } from "./software-plan.ts";
import { recordModelUsage, runCost } from "./costs.ts";

export { canSendRunInput } from "./domain.ts";

const requestSchema = z
  .object({
    runId: z.string().uuid(),
    requestId: z.string().uuid(),
    method: z.string().max(50),
    args: z.array(z.unknown()).max(8),
  })
  .strict();
const kindSchema = z.enum([
  "run",
  "evidence",
  "event",
  "resource",
  "coverage",
  "finding",
]);
const relatedSchema = z.enum([
  "evidence",
  "event",
  "resource",
  "coverage",
  "finding",
]);
const idSchema = z.string().uuid();
const text = z.string().max(100000);
// Store methods that only read. Keep this equal to the read branches of
// storeOperation; every other method is journaled before it runs.
const storeReads = new Set([
  "get",
  "active",
  "list",
  "forRun",
  "screenshotBytes",
  "shouldRedactTraceEmails",
  "call",
  "knownFindings",
]);
const OUTSIDE_RUN = "Record is outside this run.";
async function ownedRecord(
  store: PostgresStore,
  runId: string,
  kind: keyof Records,
  id: string,
) {
  const row = await store.get(kind, id);
  ensure(
    kind === "run" ? id === runId : "runId" in row && row.runId === runId,
    OUTSIDE_RUN,
    403,
  );
  return row;
}
async function ownedEvidence(store: PostgresStore, runId: string, id: string) {
  const evidence = await store.stored("evidence", id);
  ensure(evidence.runId === runId, OUTSIDE_RUN, 403);
  return evidence;
}
// What Lux keeps about records that a worker names. Their text and pictures are
// stored apart, and checking whose a record is needs neither.
async function namedEvidence(
  store: PostgresStore,
  runId: string,
  ids: string[],
) {
  if (!ids.length) return [];
  const own = new Map(
    (await store.forRun("evidence", runId, false, { ids })).map((item) => [
      item.id,
      item,
    ]),
  );
  const named = [];
  // A record that is not here is refused with the reason.
  for (const id of ids)
    named.push(own.get(id) ?? (await ownedEvidence(store, runId, id)));
  return named;
}
// Validates and redacts a worker insert. It only reads, so it can run once
// before the store transaction to stage evidence and again inside it.
async function workerInsert(
  store: PostgresStore,
  run: Run,
  args: unknown[],
  secrets: string[],
) {
  const id = run.id;
  const kind = relatedSchema.parse(args[0]),
    data = z.record(z.string(), z.unknown()).parse(args[1]);
  ensure(
    data.runId === id && !("id" in data) && !("blob" in data),
    "Invalid run record.",
    403,
  );
  for (const key of Object.keys(data)) if (data[key] === null) delete data[key];
  workerRecords[kind].parse(data);
  if (kind === "event") {
    const event = workerRecords.event.parse(data);
    const evidenceIds = [...new Set(event.details?.evidenceIds || [])];
    if (evidenceIds.length) {
      const linked = await store.query(
        "SELECT id FROM lux_records WHERE owner=$1 AND kind='evidence' AND data->>'runId'=$2 AND id=ANY($3::uuid[])",
        [store.owner, id, evidenceIds],
      );
      // Activity links are optional metadata. Keep the run ownership boundary,
      // but never stop testing because an activity link cannot be resolved.
      const owned = new Set(linked.rows.map((row) => row.id as string));
      data.details = {
        ...event.details,
        evidenceIds: evidenceIds.filter((evidenceId) => owned.has(evidenceId)),
      };
    }
  }
  if (
    kind === "evidence" &&
    (data.observation as Records["evidence"]["observation"]).screenshot
  )
    ensure(
      (await store.screenshotBytes(id)) < RUN_SCREENSHOT_BUDGET_BYTES,
      SCREENSHOT_BUDGET_MESSAGE,
    );
  if (kind === "finding")
    ensure(
      data.status === "candidate" &&
        Boolean(data.assertion) &&
        ![
          "duplicateOf",
          "duplicateReason",
          "verifiedAt",
          "observedAt",
          "regressionOf",
          "comparisonRetries",
          "verification",
        ].some((key) => key in data),
      "New findings require an assertion and independent verification.",
    );
  if (kind === "finding") {
    ensure(data.projectId === run.snapshot.project.id, "Wrong project.", 403);
    for (const evidence of await namedEvidence(
      store,
      id,
      data.evidenceIds as string[],
    ))
      ensure(
        evidence.kind !== "trace",
        "Model trace text is not test evidence.",
      );
  }
  if (kind === "evidence" && data.trace) {
    const trace = data.trace as Records["evidence"]["trace"];
    ensure(
      trace?.traceId === id.replaceAll("-", ""),
      "Trace is outside this run.",
      403,
    );
    if (trace.sessionId)
      ensure(
        (
          await store.query(
            "SELECT 1 FROM lux_sessions WHERE owner=$1 AND run_id=$2 AND session_id=$3",
            [store.owner, id, trace.sessionId],
          )
        ).rowCount,
        "Trace session is outside this run.",
        403,
      );
    for (const part of await namedEvidence(store, id, trace.parts || []))
      ensure(
        part.trace?.fragmentOf === trace.spanId && !part.trace.parts,
        "Invalid trace content reference.",
        403,
      );
  }
  return {
    kind,
    data: (kind === "evidence"
      ? // SAFETY: kind is "evidence" here; narrows generic record data to the evidence shape
        redactEvidence(data as unknown as Records["evidence"], secrets)
      : redactRecord(data, secrets)) as Omit<
      Records[typeof kind],
      keyof RecordBase
    >,
  };
}
// Uploads worker evidence before the store transaction takes the account lock.
async function stageWorkerEvidence(
  store: PostgresStore,
  run: Run,
  args: unknown[],
) {
  if (args[0] !== "evidence") return undefined;
  const { data } = await workerInsert(
    store,
    run,
    args,
    await writeSecrets(store, run),
  );
  return store.stageEvidence(
    data as Omit<Records["evidence"], keyof RecordBase>,
  );
}
const writeSecrets = async (store: PostgresStore, run: Run) =>
  Object.values((await readLogin(store, run.snapshot.project.id)) || {});
async function storeOperation(
  store: PostgresStore,
  run: Run,
  method: string,
  args: unknown[],
  secrets: string[] = [],
  staged?: StagedEvidence,
) {
  const id = run.id;
  if (method === "knownFindings" || method === "finalizeFinding") {
    ensure(args[0] === id, "Wrong run.", 403);
    return method === "knownFindings"
      ? store.knownFindings(id, knownFindingsSchema.parse(args[1]))
      : store.finalizeFinding(
          id,
          verdictSchema.parse(
            redactRecord(args[1] as Record<string, unknown>, secrets),
          ),
        );
  }
  if (method === "get") {
    const kind = kindSchema.parse(args[0]);
    const recordId = idSchema.parse(args[1]);
    // The caller read the run for this request.
    return kind === "run" && recordId === id
      ? run
      : ownedRecord(store, id, kind, recordId);
  }
  if (method === "active") return [await store.get("run", id)];
  if (method === "shouldRedactTraceEmails")
    return store.shouldRedactTraceEmails();
  if (method === "list") {
    const kind = z.enum(["run", "finding"]).parse(args[0]);
    return kind === "run" ? [run] : store.forRun("finding", id);
  }
  if (method === "screenshotBytes") {
    ensure(args[0] === id, "Wrong run.", 403);
    return store.screenshotBytes(id);
  }
  if (method === "forRun") {
    ensure(args[1] === id, "Wrong run.", 403);
    ensure(!args[3], "Workers read all of a run's records.", 403);
    return store.forRun(relatedSchema.parse(args[0]), id, false);
  }
  if (method === "reserveAction") {
    ensure(args[0] === id, "Wrong run.", 403);
    return store.reserveAction(id, z.boolean().parse(args[1]));
  }
  if (method === "event") {
    ensure(args[0] === id, "Wrong run.", 403);
    return store.event(id, redact(text.parse(args[1]), secrets));
  }
  if (["call", "beginCall", "finishCall"].includes(method)) {
    ensure(args[0] === id, "Wrong run.", 403);
    const phase = z.string().max(200).parse(args[1]),
      call = z.string().max(200).parse(args[2]);
    if (method === "call") return store.call(id, phase, call);
    if (method === "beginCall") return store.beginCall(id, phase, call);
    return store.finishCall(
      id,
      phase,
      call,
      redactToolResult(args[3], secrets),
      z
        .array(z.string().max(4096))
        .max(100)
        .default([])
        .parse(args[4] ?? undefined),
    );
  }
  if (method === "insert") {
    const { kind, data } = await workerInsert(store, run, args, secrets);
    return store.insert(kind, data, staged);
  }
  if (method === "update") {
    const kind = z
        .enum(["run", "resource", "coverage", "finding"])
        .parse(args[0]),
      recordId = idSchema.parse(args[1]);
    await ownedRecord(store, id, kind, recordId);
    const data = z.record(z.string(), z.unknown()).parse(args[2]);
    ensure(
      kind !== "finding",
      "Finding expectations are immutable. Use finalizeFinding to save a verdict.",
      403,
    );
    if (kind === "resource")
      ensure(
        Object.keys(data).every((k) =>
          ["url", "verifyUrl", "state", "error"].includes(k),
        ),
        "Resource identity and cleanup method are immutable.",
        403,
      );
    ensure(
      ![
        "id",
        "createdAt",
        "runId",
        "projectId",
        "snapshot",
        "fixCheck",
        "pullRequest",
        "previewReport",
        "repair",
        "repairResult",
        "mergeVerification",
        "repairPublishing",
        "repairCommit",
        "repairSettleAfter",
        "prompts",
        "model",
        "providerKeyId",
        "providerKeyRevision",
        "providerKeyName",
        "agentId",
        "actions",
        "continuation",
        "blob",
      ].some((k) => k in data),
      "Immutable field.",
      403,
    );
    if (kind === "run") {
      runPatch.parse(data);
      if (typeof data.candidateId === "string")
        await ownedRecord(store, id, "finding", data.candidateId);
      if (typeof data.toolCalls === "number")
        ensure(
          data.toolCalls >= (run.toolCalls || 0),
          "Invalid tool call count.",
          409,
        );
      if (
        [
          "fixIndex",
          "fixInFlight",
          "fixContext",
          "fixEvidenceId",
          "fixResult",
        ].some((k) => k in data)
      )
        ensure(run.fixCheck, "This is not a fix check.", 403);
      if (run.fixCheck) {
        ensure(
          data.phase === undefined || data.phase === "verify",
          "A fix check cannot enter exploration.",
          403,
        );
        ensure(
          data.fixContext === undefined ||
            !run.fixContext ||
            data.fixContext === run.fixContext,
          "A fix check cannot replace its identity.",
          409,
        );
        ensure(
          data.fixIndex === undefined ||
            (run.fixInFlight &&
              data.fixInFlight === false &&
              data.fixIndex === (run.fixIndex || 0) + 1 &&
              Number(data.fixIndex) <= run.fixCheck.steps.length),
          "Saved actions must complete in order.",
          409,
        );
        if (data.fixEvidenceId !== undefined) {
          ensure(
            run.fixInFlight &&
              data.fixIndex === run.fixCheck.steps.length &&
              matchingFixEvidence(
                run,
                await store.get("evidence", String(data.fixEvidenceId)),
              ),
            "Fix evidence must come from the completed saved procedure.",
            409,
          );
        }
      }
      if (data.fixResult) {
        const result = data.fixResult as NonNullable<Run["fixResult"]>;
        ensure(
          run.fixCheck &&
            run.fixIndex === run.fixCheck.steps.length &&
            !run.fixInFlight &&
            run.state === "verifying",
          "The saved procedure is incomplete.",
          409,
        );
        const evidence = await store.get("evidence", result.evidenceId);
        ensure(
          result.evidenceId === run.fixEvidenceId &&
            matchingFixEvidence(run, evidence) &&
            result.status ===
              (checkAssertion(evidence, run.fixCheck.assertion)
                ? "fixed"
                : "still_failing"),
          "Fix result does not match the saved assertion and fresh evidence.",
          409,
        );
        result.observedAt = evidence.createdAt;
        result.comparison = evaluateAssertion(evidence, run.fixCheck.assertion);
      }
      const sessions = new Set(
        [
          data.sessionId,
          data.explorerSessionId,
          ...(Array.isArray(data.verifierSessionIds)
            ? data.verifierSessionIds
            : []),
        ].filter((s): s is string => typeof s === "string"),
      );
      if (sessions.size) {
        const saved = await store.query(
          "SELECT session_id FROM lux_sessions WHERE session_id=ANY($1::text[]) AND run_id=$2 AND owner=$3",
          [[...sessions], id, store.owner],
        );
        ensure(
          saved.rowCount === sessions.size,
          "Session is outside this run.",
          403,
        );
      }
      if (data.deadline !== undefined) {
        const job = (
          await store.query("SELECT expires_at FROM lux_jobs WHERE run_id=$1", [
            id,
          ])
        ).rows[0]!;
        ensure(
          typeof data.deadline === "number" &&
            data.deadline <= new Date(job.expires_at).getTime() - 120000,
          "Run exceeds its hard limit.",
        );
      }
    }
    if (kind !== "run") {
      const {
        id: _id,
        createdAt: _created,
        updatedAt: _updated,
        ...current
      } = await store.get(kind, recordId);
      const merged = { ...current, ...data };
      for (const key of Object.keys(merged))
        if ((merged as Record<string, unknown>)[key] === null)
          delete (merged as Record<string, unknown>)[key];
      // Owner-selected report attachments are outside the worker contract.
      if ("reportAttachments" in merged) delete merged.reportAttachments;
      workerRecords[kind].parse(merged);
    }
    const updated = await store.update(
      kind,
      recordId,
      redactRecord(data, secrets),
    );
    return updated;
  }
  throw new UserError("Unsupported worker storage operation.", 403);
}
class SessionNotStartedError extends UserError {}

async function recordRejectedRequest(
  store: PostgresStore,
  runId: string,
  requestId: string,
  error: UserError | z.ZodError,
) {
  await store.query(
    "UPDATE lux_rpc SET state='rejected',response=$3 WHERE run_id=$1 AND request_id=$2",
    [
      runId,
      requestId,
      seal(
        JSON.stringify({
          message:
            error instanceof UserError
              ? error.message
              : "Invalid worker request.",
          status: error instanceof UserError ? error.status : 400,
        }),
        runId,
      ),
    ],
  );
}

class CostLimitError extends UserError {}

// Stops a run that reached its cost limit. Returns the run's cost, or nothing
// when the run has no limit.
export async function enforceCostBudget(
  store: PostgresStore,
  run: Run,
  beforeInput = true,
  allowUnknownModel = false,
) {
  const budget = runCostLimit(run);
  if (!budget) return;
  const report = await runCost(store, run);
  let projected = report.totalEstimatedMicros;
  if (beforeInput) {
    // Leave room for the next turn.
    const { peak } = (
      await store.query(
        `SELECT COALESCE(max(estimated_usd_micros),0)::bigint AS peak
         FROM lux_model_usage WHERE owner=$1 AND run_id=$2 AND turn_id<>'__session__'`,
        [store.owner, run.id],
      )
    ).rows[0]!;
    projected += Math.max(1000, Number(peak) * 2);
  }
  const meteringUnknown =
    report.meteringUnknown &&
    (!allowUnknownModel ||
      report.workerAttempts.some(
        (attempt) => attempt.estimatedMicros === null,
      ));
  if (projected < budget * 10000 && (!meteringUnknown || !beforeInput))
    return report;
  await store.transaction(async () => {
    const current = await store.get("run", run.id);
    if (
      !["queued", "running", "verifying", "paused", "blocked"].includes(
        current.state,
      )
    )
      return;
    await store.update("run", run.id, {
      state: "stopping",
      ...(beforeInput && current.sessionCreating
        ? { sessionCreating: false }
        : {}),
      stopReason: meteringUnknown
        ? "Cost limit: usage or price is unavailable"
        : "Projected cost limit reached",
    });
    await store.event(
      run.id,
      meteringUnknown
        ? "Cost limit stopped testing because usage or price is unavailable. Cleanup is pending."
        : "Projected cost limit reached. Testing stopped and cleanup is pending.",
    );
  });
  if (beforeInput)
    throw new CostLimitError(
      "Projected cost limit reached. Cleanup is pending.",
      409,
    );
  return report;
}

async function providerOperation(
  store: PostgresStore,
  run: Run,
  attemptId: string,
  method: string,
  args: unknown[],
  api: AgentsAPI,
) {
  ensure(
    !run.fixCheck,
    "Saved procedure replay cannot start model sessions.",
    403,
  );
  if (method === "create") {
    ensure(
      args[0] === run.id &&
        args[1] === run.sessionAttempt &&
        run.sessionCreating &&
        !run.sessionId,
      "Session creation is not authorized.",
      409,
    );
    if (
      !["queued", "running", "verifying"].includes(run.state) ||
      Date.now() >= run.deadline
    ) {
      await store.transaction(async () => {
        const current = await store.get("run", run.id);
        ensure(
          current.sessionAttempt === run.sessionAttempt && !current.sessionId,
          "Session creation state changed.",
          409,
        );
        ensure(
          !(
            await store.query(
              "SELECT 1 FROM lux_session_attempts WHERE run_id=$1 AND attempt_id=$2",
              [run.id, run.sessionAttempt],
            )
          ).rowCount,
          "Session creation was already attempted. Reconcile its result.",
          409,
        );
        await store.update("run", run.id, { sessionCreating: false });
      });
      throw new SessionNotStartedError("Run is not active.", 409);
    }
    await enforceCostBudget(store, run);
    await store.transaction(async () => {
      const count = (
        await store.query(
          "SELECT count(*)::int AS count FROM lux_session_attempts WHERE run_id=$1",
          [run.id],
        )
      ).rows[0]!.count;
      ensure(
        count < MAX_RUN_SESSIONS,
        "The verification session limit is reached.",
        429,
      );
      const saved = await store.query(
        "INSERT INTO lux_session_attempts VALUES($1,$2) ON CONFLICT DO NOTHING RETURNING attempt_id",
        [run.id, run.sessionAttempt],
      );
      ensure(
        saved.rowCount === 1,
        "This session creation was already attempted. Reconcile its result.",
        409,
      );
    });
    const input = await new Runner(store).sessionInput(run);
    const session = await api
      .create(
        new Runner(store).instructions(run),
        new Runner(store).tools(run),
        input,
        run.id,
        run.sessionAttempt,
        currentModel(run.model),
      )
      .catch(async (error: unknown) => {
        if (
          error instanceof APIError &&
          error.status &&
          error.status >= 400 &&
          error.status < 500 &&
          error.status !== 408
        )
          await store.update("run", run.id, { sessionCreating: false });
        throw error;
      });
    // Save the provider ID before returning it across the network.
    await store.query(
      `INSERT INTO lux_sessions(session_id,run_id,owner,attempt_id,phase)
       VALUES($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING`,
      [session.id, run.id, store.owner, attemptId, run.phase],
    );
    ensure(
      (
        await store.query(
          "SELECT 1 FROM lux_sessions WHERE session_id=$1 AND run_id=$2 AND owner=$3",
          [session.id, run.id, store.owner],
        )
      ).rowCount === 1,
      "Provider session ownership conflict.",
      409,
    );
    await store.update("run", run.id, {
      sessionId: session.id,
      sessionCreating: false,
      ...(run.phase === "verify"
        ? { verifierSessionIds: [...run.verifierSessionIds, session.id] }
        : { explorerSessionId: session.id }),
    });
    await recordModelUsage(
      store,
      run,
      attemptId,
      session.id,
      "__session__",
      session.status,
      session.usage,
    );
    return session;
  }
  if (method === "findAttempt") {
    ensure(args[0] === run.sessionAttempt, "Wrong session attempt.", 403);
    const recovered = await api.findAttempt(
      run.sessionAttempt!,
      Date.parse(run.createdAt),
    );
    if (recovered) {
      ensure(
        recovered.metadata.lux_run === run.id,
        "Provider session ownership conflict.",
        403,
      );
      await store.query(
        `INSERT INTO lux_sessions(session_id,run_id,owner,attempt_id,phase)
         VALUES($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING`,
        [recovered.id, run.id, store.owner, attemptId, run.phase],
      );
      await recordModelUsage(
        store,
        run,
        attemptId,
        recovered.id,
        "__session__",
        recovered.status,
        recovered.usage,
      );
    }
    return recovered;
  }
  const sessionId = z.string().max(200).parse(args[0]);
  const sessionRow = (
    await store.query(
      "SELECT attempt_id,phase FROM lux_sessions WHERE session_id=$1 AND run_id=$2 AND owner=$3",
      [sessionId, run.id, store.owner],
    )
  ).rows[0];
  ensure(sessionRow, "Session is outside this run.", 403);
  const sessionAttempt = sessionRow.attempt_id || attemptId;
  const sessionPhase = sessionRow.phase || run.phase;
  if (method === "retrieve") {
    const session = await api.retrieve(sessionId);
    await recordModelUsage(
      store,
      run,
      sessionAttempt,
      sessionId,
      "__session__",
      session.status,
      session.usage,
      sessionPhase,
    );
    await enforceCostBudget(store, run, false);
    return session;
  }
  if (method === "latestTurn") {
    const turn = await api.latestTurn(sessionId);
    if (turn)
      await recordModelUsage(
        store,
        run,
        sessionAttempt,
        sessionId,
        turn.id,
        turn.status,
        turn.usage,
        sessionPhase,
      );
    // A known failure must reach the runner even when its cost is unknown.
    if (turn?.status === "failed") return turn;
    if (
      turn &&
      ["completed", "cancelled", "failed"].includes(turn.status) &&
      !turn.usage
    ) {
      const session = await api.retrieve(sessionId);
      await recordModelUsage(
        store,
        run,
        sessionAttempt,
        sessionId,
        "__session__",
        session.status,
        session.usage,
        sessionPhase,
      );
    }
    const cost =
      (await enforceCostBudget(store, run, false)) ??
      (await runCost(store, run));
    return cost.meteringUnknown ? null : turn;
  }
  if (method === "cancel") return api.cancel(sessionId);
  if (method === "message") {
    if (!canSendRunInput(run))
      throw new SessionNotStartedError("Run is not active.", 409);
    if (
      !["running", "verifying", "paused", "blocked"].includes(
        (await store.get("run", run.id)).state,
      )
    )
      throw new SessionNotStartedError("Run is not active.", 409);
    await enforceCostBudget(store, run);
    return api.message(sessionId, text.parse(args[1]));
  }
  if (method === "result") {
    const action = z
      .object({
        type: z.literal("function_call"),
        turn_id: z.string(),
        call_id: z.string(),
        name: z.string(),
        arguments: z.unknown(),
      })
      .passthrough()
      .parse(args[1]);
    const saved = await store.call(
      run.id,
      toolCallPhase(run, sessionId),
      action.call_id,
    );
    ensure(
      saved?.state === "done" && saved.result,
      "Tool result is not durable.",
      409,
    );
    const current = await store.get("run", run.id);
    // An operator can pause or stop after the worker saves the result.
    if (
      ["pausing", "paused", "stopping", "cleaning", "blocked"].includes(
        current.state,
      )
    )
      return { object: "list", data: [] };
    if (!["running", "verifying"].includes(current.state))
      throw new SessionNotStartedError("Run is not active.", 409);
    await enforceCostBudget(store, current, true, true);
    api.readImage = async (id) => {
      const evidence = await ownedRecord(store, run.id, "evidence", id);
      ensure("observation" in evidence, "Image evidence is unavailable.");
      return evidence.attachmentsOmitted?.includes("screenshot")
        ? null
        : evidence.observation.screenshot;
    };
    return api.result(
      sessionId,
      action,
      JSON.parse(saved.result) as ToolResult,
    );
  }
  throw new Error("Unsupported provider operation.");
}
async function nativeBrowserOperation(
  input: z.infer<typeof requestSchema>,
  token: string,
) {
  const auth = nativeBrowserAuthorization(token, input.runId);
  describeRequest({
    owner: auth.owner,
    runId: auth.runId,
    routine: input.method !== "bootstrap",
  });
  const store = new PostgresStore(auth.owner);
  const run = await store.get("run", input.runId);
  ensure(
    nativeExecution(run) &&
      Boolean(run.sessionId) &&
      run.sessionAttempt === auth.attempt &&
      !runFinished(run),
    "Browser authorization expired or invalid.",
    401,
  );
  // Each browser session attempt may make 10,000 calls; a new attempt starts
  // again from one. Counting here does not rewrite the run record.
  const admitted = await store.query(
    `INSERT INTO lux_browser_requests AS b(owner,run_id,attempt,count) VALUES($1,$2,$3,1)
     ON CONFLICT(owner,run_id) DO UPDATE SET attempt=EXCLUDED.attempt,
       count=CASE WHEN b.attempt=EXCLUDED.attempt THEN b.count+1 ELSE 1 END
     WHERE b.attempt<>EXCLUDED.attempt OR b.count<10000
     RETURNING count`,
    [store.owner, run.id, auth.attempt],
  );
  ensure(admitted.rowCount === 1, "Browser request limit reached.", 429);
  if (input.method === "bootstrap") {
    ensure(run.state === "running", "Browser session is not active.", 409);
    ensure(
      run.nativeBrowserStartedAt,
      "Browser startup is not registered.",
      409,
    );
    if (!run.nativeBrowserReadyAt) {
      ensure(
        Date.now() - Date.parse(run.nativeBrowserStartedAt) < 180000,
        "Browser startup exceeded three minutes.",
        409,
      );
      await store.query(
        "UPDATE lux_records SET data=data||jsonb_build_object('nativeBrowserReadyAt',$3::text,'deadline',$4::bigint) WHERE owner=$1 AND kind='run' AND id=$2 AND NOT data ? 'nativeBrowserReadyAt'",
        [
          store.owner,
          run.id,
          new Date().toISOString(),
          Date.now() + runLimits(run).minutes * 60000,
        ],
      );
    }
    return Response.json({ value: await store.get("run", run.id) });
  }
  const allowed = [
    "get",
    "forRun",
    "insert",
    "update",
    "screenshotBytes",
    "reserveAction",
    "event",
  ];
  ensure(
    allowed.includes(input.method),
    "Unsupported browser store operation.",
    403,
  );
  const [kind, id, value] = input.args;
  if (input.method === "get") {
    ensure(
      ["run", "resource", "evidence"].includes(String(kind)),
      "Unsupported browser record.",
      403,
    );
    ensure(kind !== "run" || id === run.id, "Record is outside this run.", 403);
  }
  if (input.method === "forRun")
    ensure(
      ["resource", "evidence"].includes(String(kind)),
      "Unsupported browser records.",
      403,
    );
  if (input.method === "insert") {
    ensure(
      ["resource", "evidence", "event"].includes(String(kind)),
      "Unsupported browser record.",
      403,
    );
    if (kind === "resource") {
      const resource = workerRecords.resource.parse(id);
      ensure(
        inScope(
          resource.url.replace(/\{\{response\.[a-zA-Z0-9_.]+\}\}/g, "pending"),
          resource.method,
          run.snapshot,
        ) &&
          inScope(
            resource.verifyUrl.replace(
              /\{\{response\.[a-zA-Z0-9_.]+\}\}/g,
              "pending",
            ),
            "GET",
            run.snapshot,
          ),
        "Cleanup is outside scope.",
        403,
      );
    }
    if (kind === "evidence") {
      const evidence = workerRecords.evidence.parse(id);
      ensure(
        ["browser", "browser_network", "http"].includes(evidence.kind) &&
          !evidence.trace,
        "Unsupported browser evidence.",
        403,
      );
    }
  }
  if (input.method === "update") {
    ensure(
      kind === "resource" || kind === "run",
      "Unsupported browser record change.",
      403,
    );
    if (kind === "run") {
      ensure(
        value &&
          typeof value === "object" &&
          (value as Record<string, unknown>).uncertainWrite === true &&
          (value as Record<string, unknown>).state === "blocked",
        "Unsupported browser run change.",
        403,
      );
      const changes = z
        .object({
          uncertainWrite: z.literal(true),
          state: z.literal("blocked"),
          error: z.string().max(4000),
          remainingMs: z.number().min(0),
        })
        .strict()
        .parse(value);
      ensure(
        changes.remainingMs <= Math.max(0, run.deadline - Date.now()) + 1000,
        "Browser cannot extend the run.",
        403,
      );
    }
  }
  return Response.json({
    value: await storeOperation(store, run, input.method, input.args),
  });
}

export async function workerAPI(
  request: Request,
  operation: string,
  api?: AgentsAPI,
) {
  const input = requestSchema.parse(
    await jsonBody(
      request,
      // Store and browser writes can carry a screenshot or a recording.
      ["repair", "store", "native-browser"].includes(operation)
        ? MAX_EVIDENCE_BYTES
        : 256000,
    ),
  );
  const token =
    request.headers.get("authorization")?.replace(/^Bearer /, "") || "";
  if (operation === "native-browser")
    return withLogContext({ runId: input.runId }, () =>
      nativeBrowserOperation(input, token),
    );
  const job = (
    await database().query(
      `UPDATE lux_jobs SET rpc_count=rpc_count+1,
        heartbeat_at=CASE WHEN $3 THEN now() ELSE heartbeat_at END,
        rpc_window_count=CASE WHEN rpc_window<now()-interval '10 seconds' THEN 1 ELSE rpc_window_count+1 END,
        rpc_window=CASE WHEN rpc_window<now()-interval '10 seconds' THEN now() ELSE rpc_window END
        WHERE run_id=$1 AND token_hash=$2 AND state IN ('launching','active') AND expires_at>now()
        AND (connector_id IS NULL OR EXISTS (SELECT 1 FROM lux_connectors c WHERE c.id=lux_jobs.connector_id AND c.revoked_at IS NULL))
        AND rpc_count<100000 AND (rpc_window<now()-interval '10 seconds' OR rpc_window_count<200) RETURNING *`,
      [input.runId, digest(token), operation === "heartbeat"],
    )
  ).rows[0];
  ensure(job, "Worker authorization expired or invalid.", 401);
  return observe(
    "worker.rpc",
    {
      runId: input.runId,
      attemptId: job.attempt_id,
      requestId: currentLogContext()?.requestId || input.requestId,
      machineId: job.machine_id || undefined,
      operation,
    },
    () =>
      withLogContext({ owner: job.owner }, () =>
        handleWorkerOperation(input, operation, job as WorkerJob, token, api),
      ),
  );
}
interface WorkerJob {
  owner: string;
  attempt_id: string;
  machine_id: string | null;
  expires_at: string;
}
// The job $1 still belongs to the attempt $2 with the token hash $3.
const currentAttemptSql = `run_id=$1 AND attempt_id=$2 AND token_hash=$3 AND state IN ('launching','active') AND expires_at>now()
  AND (connector_id IS NULL OR EXISTS (SELECT 1 FROM lux_connectors c WHERE c.id=lux_jobs.connector_id AND c.revoked_at IS NULL))`;
async function handleWorkerOperation(
  input: z.infer<typeof requestSchema>,
  operation: string,
  job: WorkerJob,
  token: string,
  api?: AgentsAPI,
) {
  const store = new PostgresStore(job.owner);
  const attemptValues = [input.runId, job.attempt_id, digest(token)];
  const authorizeAttempt = async () => {
    const current = await store.query(
      `SELECT 1 FROM lux_jobs WHERE ${currentAttemptSql}`,
      attemptValues,
    );
    ensure(
      current.rowCount === 1,
      "Worker authorization expired or invalid.",
      401,
    );
  };
  if (operation === "heartbeat") {
    // Every waiting worker asks this every two seconds, and the job update above
    // saved the time. So this needs no account lock and no saved run. Two
    // requests at once cannot both take a command: the second one finds it
    // started. An attempt replaced since that update takes none.
    const next = (
      await store.query(
        `WITH attempt AS (SELECT 1 FROM lux_jobs WHERE ${currentAttemptSql}),
        taken AS (UPDATE lux_commands SET state='started' WHERE state='pending' AND EXISTS(SELECT 1 FROM attempt)
          AND id=(SELECT id FROM lux_commands WHERE run_id=$1 AND state='pending' ORDER BY created_at LIMIT 1)
          RETURNING id,command,message)
        SELECT EXISTS(SELECT 1 FROM attempt) AS authorized,
          (SELECT jsonb_build_object('id',id,'command',command,'message',message) FROM taken) AS command`,
        attemptValues,
      )
    ).rows[0]!;
    ensure(next.authorized, "Worker authorization expired or invalid.", 401);
    return Response.json(
      { value: next.command },
      { headers: { "Cache-Control": "no-store" } },
    );
  }
  const run = await store.get("run", input.runId);
  let value: unknown;
  if (operation === "logs") {
    ensure(input.method === "batch", "Unsupported log operation.");
    value = receiveOperationalLogs(input.args[0], {
      owner: job.owner,
      runId: input.runId,
      attemptId: job.attempt_id,
      machineId: job.machine_id || undefined,
      service: "lux-worker",
    });
  } else if (operation === "bootstrap") {
    // Block an outdated image outside the bootstrap transaction, so the
    // rejection does not roll back the block.
    if (!input.args.includes(WORKER_PROTOCOL)) {
      await authorizeAttempt();
      const error = "The configured worker image is out of date.";
      await store.query("UPDATE lux_jobs SET error=$2 WHERE run_id=$1", [
        run.id,
        error,
      ]);
      await store.update("run", run.id, {
        state: "blocked",
        error,
        remainingMs: Math.max(0, run.deadline - Date.now()),
      });
      await store.event(run.id, error);
      throw new UserError(error, 409);
    }
    value = await store.transaction(async () => {
      await authorizeAttempt();
      ensure(
        !run.repair || input.args.includes("repair-v1"),
        "This worker image does not support repository fixes.",
        409,
      );
      const login = runsUntrustedCode(run)
        ? undefined
        : await readLogin(store, run.snapshot.project.id);
      ensure(
        !login || input.args.includes("login-credentials-v1"),
        "This worker image does not support login credentials.",
        409,
      );
      ensure(
        !run.fixCheck || input.args.includes("verify-fix-v1"),
        "This worker image does not support saved procedure replay.",
        409,
      );
      ensure(
        !run.continuation || input.args.includes("continue-run-v1"),
        "This worker image does not support run continuation.",
        409,
      );
      ensure(
        !run.snapshot.agent.software ||
          input.args.includes("software-computer-v1"),
        "This worker image does not support software testing.",
        409,
      );
      // Repair and preview runs execute unreviewed code; they receive no secrets.
      const apiTokens = runsUntrustedCode(run)
        ? []
        : (
            await runApiTokens(store, run.snapshot.project, {
              ...run.snapshot.agent,
              execution: "local_worker",
            })
          ).tokens;
      ensure(
        !apiTokens.length || input.args.includes("api-tokens-v1"),
        "This worker image does not support API tokens.",
        409,
      );
      const credentials: Record<string, string> = {};
      const rows = await store.query(
        "SELECT name,value FROM lux_secrets WHERE owner=$1 AND project_id=$2",
        [store.owner, run.snapshot.project.id],
      );
      const allowed = runsUntrustedCode(run)
        ? []
        : (run.snapshot.agent.software?.credentials.map((item) =>
            softwareSecretName(item.variable),
          ) ?? []);
      for (const row of rows.rows)
        if (allowed.includes(row.name))
          credentials[row.name] = unseal(
            row.value,
            `${store.owner}:${run.snapshot.project.id}:${row.name}`,
          );
      await store.query(
        "UPDATE lux_reservations SET machine_started_at=COALESCE(machine_started_at,now()) WHERE owner=$1 AND run_id=$2 AND attempt_id=$3",
        [store.owner, run.id, job.attempt_id],
      );
      return {
        run,
        credentials,
        login,
        apiTokens,
        expiresAt: new Date(job.expires_at).getTime(),
      };
    });
  } else if (operation === "failure") {
    const stage = z
      .enum(["bootstrap", "heartbeat", "load-run", "run-step", "wait"])
      .parse(input.args[0]);
    const error = `Worker process failed during ${stage}.`;
    await store.transaction(async () => {
      await authorizeAttempt();
      await store.query("UPDATE lux_jobs SET error=$2 WHERE run_id=$1", [
        run.id,
        error,
      ]);
      await store.update("run", run.id, {
        state: "blocked",
        error,
        remainingMs: Math.max(0, run.deadline - Date.now()),
      });
      await store.event(run.id, error);
    });
  } else if (operation === "ack") {
    await store.transaction(async () => {
      await authorizeAttempt();
      await store.query(
        "UPDATE lux_commands SET state='done' WHERE run_id=$1 AND id=$2 AND state='started'",
        [run.id, idSchema.parse(input.args[0])],
      );
    });
  } else if (operation === "store" && storeReads.has(input.method)) {
    // A read has no effect to replay, so it needs no receipt and no account
    // lock. The job update above already authorized this attempt.
    value = await storeOperation(store, run, input.method, input.args);
  } else {
    ensure(
      ["store", "provider", "repair"].includes(operation),
      "Unknown operation.",
      404,
    );
    // Journal before any effect. A lost response must not repeat a write. This
    // needs no account lock: holding the job's row makes a change that stops
    // this attempt wait until its receipt shows, and data deletion counts
    // receipts only after the job stopped.
    const started = await store.query(
      `WITH attempt AS (SELECT 1 FROM lux_jobs WHERE ${currentAttemptSql} FOR SHARE)
       INSERT INTO lux_rpc SELECT $1,$4,'started',NULL FROM attempt
       ON CONFLICT DO NOTHING RETURNING 1`,
      [...attemptValues, input.requestId],
    );
    if (!started.rowCount) {
      const prior = (
        await store.query(
          "SELECT state,response FROM lux_rpc WHERE run_id=$1 AND request_id=$2",
          [run.id, input.requestId],
        )
      ).rows[0];
      ensure(prior, "Worker authorization expired or invalid.", 401);
      if (prior.state === "rejected") {
        const error = JSON.parse(unseal(prior.response, input.runId));
        throw new UserError(error.message, error.status);
      }
      ensure(
        prior.state === "done",
        "Previous operation has an unknown result.",
        409,
      );
      return Response.json(JSON.parse(unseal(prior.response, input.runId)), {
        headers: { "Cache-Control": "no-store" },
      });
    }
    value =
      operation === "repair"
        ? await (async () => {
            ensure(
              run.repair && !run.repair.fork && input.method === "publish",
              "Invalid repair operation.",
              403,
            );
            return publishRepair(
              store,
              run,
              input.args[0],
              await repairPublisher(store, run),
            );
          })()
        : operation === "store"
          ? await (async () => {
              const staged =
                input.method === "insert"
                  ? await stageWorkerEvidence(store, run, input.args)
                  : undefined;
              return store.withStagedEvidence(staged, () =>
                store.transaction(async () =>
                  storeOperation(
                    store,
                    await store.get("run", run.id),
                    input.method,
                    input.args,
                    [
                      "event",
                      "insert",
                      "update",
                      "finishCall",
                      "finalizeFinding",
                    ].includes(input.method)
                      ? await writeSecrets(store, run)
                      : [],
                    staged,
                  ),
                ),
              );
            })().catch(async (error) => {
              // Validation failures rolled back the store transaction; their outcome is known.
              if (error instanceof UserError || error instanceof z.ZodError)
                await recordRejectedRequest(
                  store,
                  run.id,
                  input.requestId,
                  error,
                );
              throw error;
            })
          : await providerOperation(
              store,
              run,
              job.attempt_id,
              input.method,
              input.args,
              api || (await accountProvider(store, false, run)),
            ).catch(async (error) => {
              if (
                error instanceof SessionNotStartedError ||
                error instanceof CostLimitError
              )
                await recordRejectedRequest(
                  store,
                  run.id,
                  input.requestId,
                  error,
                );
              if (error instanceof APIError) {
                const safe = providerError(error, false, run.model);
                // A rejected read has no uncertain write. Keep its receipt so
                // continuation does not mistake it for an unfinished operation.
                if (
                  ["retrieve", "latestTurn", "findAttempt"].includes(
                    input.method,
                  )
                )
                  await recordRejectedRequest(
                    store,
                    run.id,
                    input.requestId,
                    safe,
                  );
                const cause =
                  error instanceof APIConnectionTimeoutError
                    ? "timeout"
                    : error.status
                      ? `HTTP ${error.status}`
                      : "connection error";
                await store.event(
                  run.id,
                  `Provider ${input.method} failed: ${cause}.`,
                );
                if (
                  [
                    "openai_key_invalid",
                    "anthropic_key_invalid",
                    "google_key_invalid",
                  ].includes(safe.code)
                )
                  await invalidateProviderKey(
                    store,
                    modelProvider(run.model),
                    run.providerKeyId || "default",
                    run.providerKeyRevision || 1,
                  );
                throw safe;
              }
              throw error;
            });
    await store.query(
      "UPDATE lux_rpc SET state='done',response=$3 WHERE run_id=$1 AND request_id=$2",
      [
        run.id,
        input.requestId,
        seal(JSON.stringify({ value: value ?? null }), run.id),
      ],
    );
  }
  return Response.json(
    { value: value ?? null },
    { headers: { "Cache-Control": "no-store" } },
  );
}
