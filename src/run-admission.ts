import { isClerkAPIResponseError } from "@clerk/backend/errors";
import { admissionTransaction } from "./repository-admission.ts";
import { projectRepository } from "./repository-address.ts";
import { fixChoices, type FixChoice } from "./repair-rules.ts";
import { isAccountDeleted, isPersonRemoved } from "./account-status.ts";
import { isDeepStrictEqual } from "node:util";
import { randomUUID } from "node:crypto";
import * as z from "zod";
import { PostgresStore, database } from "./postgres.ts";
import { enqueue } from "./hosted-runs.ts";
import { ensure, UserError, ScopeConflictError } from "./domain.ts";
import type { QueuedStart, Run, PaymentMethod, Agent } from "./domain.ts";
import { AdmissionCapacityError } from "./admission-errors.ts";
import {
  ADMISSION_REASONS,
  admissionDescription,
  admissionWait,
} from "./admission-view.ts";
import {
  agentSettingsRevision,
  matchesQueuedSettings,
} from "./agent-settings.ts";
import { MAX_RUN_WAIT_MS } from "./run-limits.ts";
import { scopes } from "./customer-permissions.ts";
import {
  currentWorkspaceRequest,
  withSavedWorkspaceRequest,
} from "./workspace-request.ts";
import type { WorkspaceRequest } from "./workspace-request.ts";
import { workspaceAutomationAccess } from "./service-accounts.ts";
import { identityDirectory, isPersonOwner } from "./identity.ts";
import { log } from "./operational-logs.ts";
import { DatabaseUnavailableError, httpFailure } from "./http-errors.ts";
import { recordWorkspaceAudit } from "./workspace-audit-events.ts";
// Current | event | guard | result
// none | start | capacity + scope available | run + receipt commit atomically
// none | start | temporary capacity/scope conflict | waiting, no reservation
// waiting | repeated start | same agent | same request; authority is unchanged
// waiting | sweep | current identity, scopes, policy, unchanged settings | admit
// waiting | capacity/scope conflict | before deadline | defer, no paid work
// waiting | transient failure | fewer than five failures | bounded backoff
// waiting | cancel/revocation/settings change/expiry/fifth failure | end + audit
// Admission holds the owner lock. A successful run and queue removal commit
// together; a lost response cannot create a second allocation.
export type ManualStart =
  | { kind: "started"; run: Run }
  | { kind: "queued"; queuedStart: QueuedStart };
type StartRequest = Pick<
  QueuedStart,
  | "fixPreference"
  | "source"
  | "paymentMethod"
  | "providerKeyId"
  | "providerKeyRevision"
>;
const authorityInput = z
  .object({
    actor: z.string().min(1).max(200),
    chatConnectionId: z.uuid().optional(),
    delegatedScopes: z.array(z.enum(scopes)).max(scopes.length),
    sessionId: z.string().max(200).optional(),
    serviceAccountId: z.uuid().optional(),
    serviceTokenId: z.uuid().optional(),
    accessId: z.uuid().optional(),
    accessKind: z.enum(["token", "oauth"]).optional(),
  })
  .strict();
const reasonInput = z
  .object({
    kind: z.enum(ADMISSION_REASONS),
    branchWait: z.literal(true).optional(),
    runId: z.uuid().optional(),
    agentName: z.string().max(200).optional(),
  })
  .strict();
const requestInput = z
  .object({
    fixPreference: z.enum(fixChoices).optional(),
    source: z.enum(["web", "api", "slack", "discord", "deployment"]).optional(),
    paymentMethod: z.enum(["customer_key", "prepaid"]).optional(),
    providerKeyId: z.string().max(100).optional(),
    providerKeyRevision: z.number().int().min(1).optional(),
  })
  .strict();
type Admission = {
  id: string;
  owner: string;
  agent_id: string;
  request: unknown;
  authority: unknown;
  agent_revision: string;
  reason: unknown;
  requested_at: Date | string;
  next_attempt_at: Date | string;
  failures: number;
};
const LEGACY_AGENT_REVISION = "legacy";
function view(row: Admission): QueuedStart {
  const reason = reasonInput.parse(row.reason);
  return {
    ...requestInput.parse(row.request),
    id: row.id,
    requestedAt: new Date(row.requested_at).toISOString(),
    reason: reason.kind,
    ...(reason.runId ? { waitingForRunId: reason.runId } : {}),
    ...(reason.agentName ? { waitingForAgentName: reason.agentName } : {}),
  };
}
export function queuedStartView(agentId: string, queuedStart: QueuedStart) {
  return {
    queued: true as const,
    agentId,
    ...queuedStart,
    message:
      !queuedStart.reason || queuedStart.reason === "scope"
        ? `${admissionWait(queuedStart)}. This run starts automatically after that.`
        : `${admissionWait(queuedStart)}. ${admissionDescription(queuedStart)}`,
  };
}
async function find(store: PostgresStore, agentId: string) {
  return (
    await store.query(
      "SELECT * FROM lux_run_admissions WHERE owner=$1 AND agent_id=$2 FOR UPDATE",
      [store.owner, agentId],
    )
  ).rows[0] as Admission | undefined;
}
async function authority(store: PostgresStore, agent: Agent) {
  const current = currentWorkspaceRequest();
  if (current)
    return authorityInput.parse({
      actor: current.actor,
      chatConnectionId: current.chatConnectionId,
      delegatedScopes: current.delegatedScopes,
      sessionId: current.sessionId,
      serviceAccountId: current.serviceAccountId,
      serviceTokenId: current.serviceTokenId,
      accessId: current.accessId,
      accessKind: current.accessKind,
    });
  const automation = await workspaceAutomationAccess(store, agent);
  return authorityInput.parse({
    actor: automation?.actor || store.owner,
    delegatedScopes: automation?.scopes || scopes,
    serviceAccountId: automation?.serviceAccountId,
  });
}
async function withAuthority<T>(
  store: PostgresStore,
  row: Admission,
  work: () => Promise<T>,
) {
  const saved = authorityInput.parse(row.authority);
  // The account may have changed since the start was requested.
  ensure(
    !(await isPersonRemoved(store, saved.actor)),
    "The person who asked for it no longer has access.",
    403,
  );
  let delegated = [...saved.delegatedScopes];
  const { source } = requestInput.parse(row.request);
  // An internal start stores the automation identity without a customer token.
  if (saved.serviceAccountId && !saved.serviceTokenId) {
    const automation = await workspaceAutomationAccess(
      store,
      await store.get("agent", row.agent_id),
    );
    ensure(
      automation?.serviceAccountId === saved.serviceAccountId,
      "The workspace automation service account is unavailable.",
      403,
    );
  }
  if (
    store.owner.startsWith("workspace:") &&
    (source === "slack" || source === "discord")
  ) {
    const linked =
      saved.chatConnectionId &&
      !saved.serviceAccountId &&
      (await store.query(
        "SELECT 1 FROM lux_webhooks WHERE owner=$1 AND id=$2 AND kind=$3 AND oauth_managed=true AND connected_actor=$4 AND (kind<>'slack' OR slack_mentions_enabled=true)",
        [store.owner, saved.chatConnectionId, source, saved.actor],
      ));
    ensure(
      linked && linked.rowCount,
      "The chat connection that requested this start is unavailable. Request a new start.",
      403,
    );
    ensure(
      !(await isAccountDeleted(store, saved.actor)),
      "Account is deleted.",
      403,
    );
    const automation = await workspaceAutomationAccess(store);
    delegated = delegated.filter((scope) => automation?.scopes.includes(scope));
  }
  if (saved.accessId && saved.accessKind) {
    const tokenOwner = saved.serviceAccountId ? store.owner : saved.actor;
    const table =
      saved.accessKind === "token"
        ? "lux_customer_tokens"
        : "lux_agent_connections";
    // A connection's access token lasts minutes, less than many waits, and is
    // replaced in place. The connection itself decides: its expiry, whether it
    // was disconnected, and its current scopes.
    const valid = (
      await store.query(
        `SELECT scopes FROM ${table} WHERE owner=$1 AND id=$2 AND revoked_at IS NULL AND expires_at>now()`,
        [tokenOwner, saved.accessId],
      )
    ).rows[0];
    ensure(
      valid,
      "The access that requested this start has expired or been revoked.",
      403,
    );
    delegated = delegated.filter((scope) => valid.scopes.includes(scope));
  }
  ensure(
    delegated.includes("run"),
    "The access that requested this start cannot run agents.",
    403,
  );
  if (saved.sessionId) {
    await (
      await identityDirectory()
    ).requireActiveSession(saved.actor, saved.sessionId);
  } else if (isPersonOwner(saved.actor)) {
    await (await identityDirectory()).requireActiveAccount(saved.actor);
  }
  const context: WorkspaceRequest = {
    ...saved,
    owner: store.owner,
    company: store.owner !== saved.actor,
    scopes: delegated,
    delegatedScopes: delegated,
    method: "POST",
    path: `/api/agents/${row.agent_id}/runs`,
  };
  return withSavedWorkspaceRequest(store, context, work);
}
// A provider's message, stack or nested errors can contain account data.
function retryFailure(step: string, error: unknown) {
  if (error && isClerkAPIResponseError(error))
    return {
      step,
      reason: "Clerk request failed",
      code: error.errors.some((issue) => issue.code === "unexpected_error")
        ? "unexpected_error"
        : undefined,
      status: Number.isInteger(error.status) ? error.status : undefined,
    };
  const { cause, status } = httpFailure(error);
  const reason =
    cause instanceof DatabaseUnavailableError
      ? "Database unavailable"
      : cause instanceof z.ZodError
        ? "Invalid data"
        : cause instanceof TypeError
          ? "TypeError"
          : cause instanceof UserError
            ? "Request failed"
            : "Unexpected error";
  return { step, reason, status };
}
function waiting(error: unknown) {
  return error instanceof ScopeConflictError
    ? { kind: "scope" as const, runId: error.runId, agentName: error.agentName }
    : error instanceof AdmissionCapacityError
      ? { kind: error.reason }
      : undefined;
}
async function start(
  store: PostgresStore,
  agentId: string,
  request: StartRequest,
) {
  return store.savepoint(() =>
    enqueue(
      store,
      agentId,
      false,
      undefined,
      request.source,
      request.paymentMethod,
      undefined,
      undefined,
      request.providerKeyId === undefined &&
        request.providerKeyRevision === undefined
        ? undefined
        : { id: request.providerKeyId, revision: request.providerKeyRevision },
      undefined,
      undefined,
      request.fixPreference,
    ),
  );
}
async function publish(store: PostgresStore, row: Admission) {
  const current = await store.get("agent", row.agent_id),
    next = view(row);
  if (!isDeepStrictEqual(current.queuedStart, next) || current.queuedStartError)
    await store.update("agent", row.agent_id, {
      queuedStart: next,
      queuedStartError: undefined,
    });
  return next;
}
export async function startManualRun(
  store: PostgresStore,
  agentId: string,
  source?: QueuedStart["source"],
  paymentMethod?: PaymentMethod,
  billingKey?: { id?: string; revision?: number },
  fixPreference?: FixChoice,
): Promise<ManualStart> {
  return store.transaction(async () => {
    const agent = await store.get("agent", agentId);
    ensure(!agent.archivedAt, "Restore this agent before running it.", 409);
    ensure(
      !(await store.active()).some((run) => run.agentId === agentId),
      "This agent already has an unfinished run.",
      409,
    );
    const current = await find(store, agentId);
    if (current)
      return { kind: "queued", queuedStart: await publish(store, current) };
    const request: StartRequest = {
      ...(fixPreference ? { fixPreference } : {}),
      ...(source ? { source } : {}),
      ...(paymentMethod ? { paymentMethod } : {}),
      ...(billingKey?.id ? { providerKeyId: billingKey.id } : {}),
      ...(billingKey?.revision !== undefined
        ? { providerKeyRevision: billingKey.revision }
        : {}),
    };
    try {
      const run = await start(store, agentId, request);
      if (agent.queuedStartError)
        await store.update("agent", agentId, {
          queuedStartError: undefined,
          queuedStart: undefined,
        });
      return { kind: "started", run };
    } catch (error) {
      const reason = waiting(error);
      if (!reason) throw error;
      const count = (
        await store.query(
          "SELECT count(*)::int AS n FROM lux_run_admissions WHERE owner=$1",
          [store.owner],
        )
      ).rows[0].n;
      ensure(
        count < 100,
        "This workspace already has 100 waiting starts. Cancel one before adding another.",
        429,
      );
      const id = randomUUID(),
        project = await store.get("project", agent.projectId);
      const row = (
        await store.query(
          "INSERT INTO lux_run_admissions(id,owner,agent_id,request,authority,agent_revision,reason) VALUES($1,$2,$3,$4,$5,$6,$7) RETURNING *",
          [
            id,
            store.owner,
            agentId,
            request,
            await authority(store, agent),
            agentSettingsRevision(agent, project.origin),
            reason,
          ],
        )
      ).rows[0] as Admission;
      store.noteAuditResource("run-admission", id, "create");
      return { kind: "queued", queuedStart: await publish(store, row) };
    }
  });
}
async function end(
  store: PostgresStore,
  row: Admission,
  error?: string,
  runId?: string,
) {
  await store.query(
    "DELETE FROM lux_run_admissions WHERE owner=$1 AND agent_id=$2 AND id=$3",
    [store.owner, row.agent_id, row.id],
  );
  store.noteAuditResource(
    "run-admission",
    row.id,
    error ? "failed" : "admitted",
  );
  await store.update("agent", row.agent_id, {
    queuedStart: undefined,
    queuedStartError: error,
  });
  if (store.owner.startsWith("workspace:")) {
    const actor = authorityInput.safeParse(row.authority);
    await recordWorkspaceAudit(store, {
      actor: actor.success ? actor.data.actor : "system:run-admission",
      action: error ? "run.admission.failed" : "run.admission.admitted",
      resourceId: row.id,
      ...(runId
        ? { resources: [{ kind: "run", id: runId, operation: "create" }] }
        : {}),
    });
  }
}
export async function cancelQueuedStart(store: PostgresStore, agentId: string) {
  return store.transaction(async () => {
    const current = await find(store, agentId);
    if (current) {
      await store.query(
        "DELETE FROM lux_run_admissions WHERE owner=$1 AND agent_id=$2",
        [store.owner, agentId],
      );
      store.noteAuditResource("run-admission", current.id, "cancel");
    }
    return store.update("agent", agentId, { queuedStart: undefined });
  });
}
export async function startQueuedRun(
  store: PostgresStore,
  agentId: string,
  signal?: AbortSignal,
) {
  return admissionTransaction(store, { agentId, signal }, async () => {
    const row = await find(store, agentId);
    if (!row) return;
    let queued: QueuedStart;
    try {
      queued = view(row);
    } catch {
      await end(
        store,
        row,
        "Saved queue data is invalid. Request a new start.",
      );
      return;
    }
    if (Date.now() - new Date(row.requested_at).getTime() > MAX_RUN_WAIT_MS) {
      await end(
        store,
        row,
        queued.reason && queued.reason !== "scope"
          ? "No run slot became available before this request expired."
          : `${queued.waitingForAgentName || "The overlapping run"} did not finish in time, so this run did not start.`,
      );
      return;
    }
    let branchWait = reasonInput.parse(row.reason).branchWait;
    let step = "load settings";
    try {
      const agent = await store.get("agent", agentId),
        project = await store.get("project", agent.projectId);
      ensure(
        // Starts queued before durable admission have no saved settings to
        // compare; they run with the current settings, as they did before.
        row.agent_revision === LEGACY_AGENT_REVISION ||
          matchesQueuedSettings(agent, project.origin, row.agent_revision),
        "Agent settings changed. Review them and request this start again.",
        409,
      );
      // A schedule may start before the queue is swept. Keep a request
      // delayed by its branch, even if it also had to wait for a slot.
      // A capacity wait alone still has the usual busy-agent check.
      if (
        queued.reason === "scope" &&
        !project.privateRepository &&
        projectRepository(project)
      )
        branchWait = true;
      step = "check access";
      const run = await withAuthority(store, row, async () => {
        step = "start run";
        if (branchWait) {
          const own = (await store.active()).find((r) => r.agentId === agentId);
          if (own)
            throw new ScopeConflictError(own.id, own.snapshot.agent.name);
        }
        return start(store, agentId, requestInput.parse(row.request));
      });
      step = "finish admission";
      await end(store, row, undefined, run.id);
      return { kind: "started" as const, run };
    } catch (error) {
      const reason = waiting(error);
      if (reason) {
        await store.query(
          "UPDATE lux_run_admissions SET reason=$3,failures=0,last_attempt_at=now(),next_attempt_at=now()+interval '15 seconds' WHERE owner=$1 AND id=$2",
          [store.owner, row.id, { ...reason, branchWait }],
        );
        await publish(store, { ...row, reason });
        return;
      }
      const transient = !(error instanceof UserError) || error.status >= 500;
      if (transient && row.failures < 4) {
        const retried = await store.query(
          "UPDATE lux_run_admissions SET reason=$3,failures=failures+1,last_attempt_at=now(),next_attempt_at=now()+make_interval(secs=>LEAST(300,15*power(2,failures)::int)) WHERE owner=$1 AND id=$2 RETURNING *",
          [store.owner, row.id, { kind: "retry", branchWait }],
        );
        await publish(store, retried.rows[0]);
        log.error("Run admission will retry after a transient failure.", {
          error: retryFailure(step, error),
        });
        return;
      }
      await end(
        store,
        row,
        `This run did not start: ${error instanceof UserError && error.status < 500 ? error.message : "Lux could not admit it after five attempts. Request a new start."}`,
      );
      if (transient)
        log.error("Run admission needs review.", {
          requestId: row.id,
          error: retryFailure(step, error),
        });
    }
  });
}
export async function processRunAdmissions(
  limit = 20,
  deadline = Date.now() + 10000,
  // A slot was just freed, so capacity waits need not finish their 15 seconds.
  // Starts that failed keep their longer delay.
  slotFreed = false,
) {
  ensure(
    Number.isInteger(limit) && limit >= 1 && limit <= 100,
    "Invalid admission batch size.",
  );
  // One oldest due request per owner per sweep. A large or failing company
  // cannot consume every admission slot ahead of another company.
  const rows = (
    await database().query(
      "SELECT owner,agent_id FROM (SELECT owner,agent_id,sequence,last_attempt_at,requested_at,row_number() OVER(PARTITION BY owner ORDER BY COALESCE(last_attempt_at,requested_at),sequence) AS position FROM lux_run_admissions WHERE next_attempt_at<=now() OR ($2 AND reason->>'kind'<>'retry')) q WHERE position=1 ORDER BY COALESCE(last_attempt_at,requested_at),sequence LIMIT $1",
      [limit, slotFreed],
    )
  ).rows;
  // One lookup budget for the whole sweep, even if GitHub is down.
  const signal = AbortSignal.timeout(
    Math.max(0, Math.min(1000, deadline - Date.now())),
  );
  let processed = 0;
  for (const row of rows) {
    if (Date.now() >= deadline) break;
    try {
      await startQueuedRun(new PostgresStore(row.owner), row.agent_id, signal);
      processed++;
    } catch (error) {
      log.error("A queued start needs another attempt.", {
        agentId: row.agent_id,
        error: retryFailure("start queued run", error),
      });
    }
  }
  return processed;
}
