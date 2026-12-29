import { billingRunRows } from "./run-attribution.ts";
import { nativeExecution } from "./native-execution.ts";
import { observe, annotateTelemetry, logFailure } from "./observability.ts";
import type { TokenUsage } from "openai/resources/beta/agents/agents";
import { runCostLimit } from "./run-limits.ts";
import { MODEL, ensure } from "./domain.ts";
import type { Run } from "./domain.ts";
import { runBillingMode, runMarkupPercent } from "./prepaid.ts";
import type { PostgresStore } from "./postgres.ts";

import { modelProvider, modelPrice } from "./models.ts";
import { OPENAI_CONTAINER_BLOCK } from "./pricing.ts";
import { terminalRun } from "./run-transitions.ts";
export const MODEL_PRICE = modelPrice();

export function modelEstimate(
  usage: TokenUsage | null,
  price: NonNullable<Run["billing"]>["modelPrice"] = MODEL_PRICE,
) {
  if (!usage) return null;
  const input = usage.input_tokens;
  const cached = usage.input_tokens_details?.cached_tokens ?? 0;
  const output = usage.output_tokens;
  const reasoning = usage.output_tokens_details?.reasoning_tokens ?? 0;
  ensure(
    [input, cached, output, reasoning].every(
      (value) => Number.isSafeInteger(value) && value >= 0,
    ) &&
      cached <= input &&
      reasoning <= output,
    "Provider usage is invalid.",
    502,
  );
  const native = usage as TokenUsage & {
    cache_write_5m_tokens?: number;
    cache_write_1h_tokens?: number;
    runtime_micros?: number;
    provider_tool_micros?: number;
  };
  const cachePremium =
    (native.cache_write_5m_tokens || 0) * price.inputMicrosPerMillion * 0.25 +
    (native.cache_write_1h_tokens || 0) * price.inputMicrosPerMillion;
  ensure(
    [
      native.cache_write_5m_tokens || 0,
      native.cache_write_1h_tokens || 0,
      native.runtime_micros || 0,
      native.provider_tool_micros || 0,
    ].every((v) => Number.isSafeInteger(v) && v >= 0),
    "Provider usage is invalid.",
    502,
  );
  const micros = Math.ceil(
    ((input - cached) * price.inputMicrosPerMillion +
      cached * price.cachedInputMicrosPerMillion +
      output * price.outputMicrosPerMillion +
      cachePremium) /
      1000000 +
      (native.runtime_micros || 0) +
      (native.provider_tool_micros || 0),
  );
  ensure(Number.isSafeInteger(micros), "Provider usage is too large.", 502);
  return { input, cached, output, reasoning, micros };
}

export function workerCharge(
  run: Pick<Run, "billing"> | undefined,
  micros: number,
) {
  return run?.billing?.usageVersion
    ? Math.ceil((micros * (100 + run.billing.markupPercent)) / 100)
    : micros;
}

// Local Podman workers use the operator's own machine. Hosted Lux has no
// worker compute of its own, so a worker reservation is never charged.
export const LOCAL_WORKER_PRICE = {
  region: "local",
  size: "podman",
  version: "local-no-fly-charge-2026-09-24",
  nanos: 0,
} as const;

export function workerEstimate(
  started: Date | string | null,
  stopped: Date | string | null,
  nanos: number | null,
) {
  if (!started || !stopped || nanos === null) return null;
  const seconds = Math.max(
    0,
    Math.ceil(
      (new Date(stopped).getTime() - new Date(started).getTime()) / 1000,
    ),
  );
  return Math.ceil((seconds * nanos) / 1000);
}

export async function recordModelUsage(
  store: PostgresStore,
  run: Run,
  attemptId: string,
  sessionId: string,
  turnId: string,
  status: string,
  usage: TokenUsage | null,
  phase: "explore" | "verify" = run.phase,
) {
  let estimate: ReturnType<typeof modelEstimate> = null;
  try {
    estimate = modelEstimate(usage, run.billing?.modelPrice);
  } catch (error) {
    // Metering must not make a completed provider request look uncertain.
    logFailure("Run cost could not be estimated", error, {
      owner: store.owner,
      runId: run.id,
    });
  }
  const terminal = ["completed", "cancelled", "failed", "idle"].includes(
    status,
  );
  const state = terminal ? (estimate ? "estimated" : "unknown") : "pending";
  const saved = await store.query(
    `INSERT INTO lux_model_usage
      (owner,run_id,attempt_id,session_id,turn_id,phase,model,state,input_tokens,
       cached_input_tokens,output_tokens,reasoning_tokens,estimated_usd_micros,price_version)
     VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)
     ON CONFLICT(owner,session_id,turn_id) DO UPDATE SET
       state=CASE WHEN EXCLUDED.state='estimated' THEN 'estimated'
         WHEN lux_model_usage.state='estimated' THEN 'estimated' ELSE EXCLUDED.state END,
       input_tokens=COALESCE(EXCLUDED.input_tokens,lux_model_usage.input_tokens),
       cached_input_tokens=COALESCE(EXCLUDED.cached_input_tokens,lux_model_usage.cached_input_tokens),
       output_tokens=COALESCE(EXCLUDED.output_tokens,lux_model_usage.output_tokens),
       reasoning_tokens=COALESCE(EXCLUDED.reasoning_tokens,lux_model_usage.reasoning_tokens),
       estimated_usd_micros=COALESCE(EXCLUDED.estimated_usd_micros,lux_model_usage.estimated_usd_micros),
       price_version=COALESCE(EXCLUDED.price_version,lux_model_usage.price_version),
       updated_at=now()
     WHERE lux_model_usage.run_id=EXCLUDED.run_id`,
    [
      store.owner,
      run.id,
      attemptId,
      sessionId,
      turnId,
      phase,
      run.model || MODEL,
      state,
      estimate?.input ?? null,
      estimate?.cached ?? null,
      estimate?.output ?? null,
      estimate?.reasoning ?? null,
      estimate?.micros ?? null,
      estimate
        ? (run.billing?.modelPrice.version ?? MODEL_PRICE.version)
        : null,
    ],
  );
  ensure(saved.rowCount === 1, "Provider usage ownership conflict.", 409);
}

type ModelRow = {
  session_id: string;
  turn_id: string;
  phase: string;
  model: string;
  state: "pending" | "estimated" | "unknown";
  input_tokens: string | null;
  cached_input_tokens: string | null;
  output_tokens: string | null;
  reasoning_tokens: string | null;
  estimated_usd_micros: string | null;
  price_version: string | null;
};
type WorkerRow = {
  attempt_id: string;
  machine_id: string | null;
  machine_started_at: Date | null;
  machine_stopped_at: Date | null;
  worker_region: string | null;
  worker_size: string | null;
  worker_price_version: string | null;
  worker_nanos_per_second: string | null;
  worker_estimated_usd_micros: string | null;
  settled_at: Date | null;
  charged_minutes: number | null;
};

export async function runCost(store: PostgresStore, run: Run) {
  return observe("run.cost", { runId: run.id, phase: run.phase }, async () => {
    const cost = await calculateRunCost(store, run);
    annotateTelemetry({
      estimatedMicros: cost.totalEstimatedMicros,
      costStatus: cost.status,
      missingUsageCount: cost.unknown.length,
      inputTokens: cost.tokens.input,
      outputTokens: cost.tokens.output,
    });
    return cost;
  });
}
async function calculateRunCost(store: PostgresStore, run: Run) {
  const [modelRows, workerRows, sessionRows] = await Promise.all([
    store.query(
      `SELECT session_id,turn_id,phase,model,state,input_tokens,cached_input_tokens,
        output_tokens,reasoning_tokens,estimated_usd_micros,price_version
       FROM lux_model_usage
       WHERE owner=$1 AND run_id=$2 ORDER BY session_id,turn_id`,
      [store.owner, run.id],
    ),
    store.query(
      `SELECT attempt_id,machine_id,machine_started_at,machine_stopped_at,
        worker_region,worker_size,worker_price_version,
        worker_nanos_per_second,worker_estimated_usd_micros,settled_at,charged_minutes
       FROM lux_reservations WHERE owner=$1 AND run_id=$2 ORDER BY attempt_id`,
      [store.owner, run.id],
    ),
    store.query(
      "SELECT session_id FROM lux_sessions WHERE owner=$1 AND run_id=$2",
      [store.owner, run.id],
    ),
  ]);
  const bySession = new Map<string, ModelRow[]>();
  for (const row of modelRows.rows as ModelRow[]) {
    const rows = bySession.get(row.session_id) || [];
    rows.push(row);
    bySession.set(row.session_id, rows);
  }
  let ratedModelMicros = 0;
  const markupPercent = runMarkupPercent(run);
  let inputTokens = 0;
  let cachedInputTokens = 0;
  let outputTokens = 0;
  let unknownModel = sessionRows.rows.some(
    (row) => !bySession.has(row.session_id),
  );
  let pendingModel = false;
  for (const rows of bySession.values()) {
    const session = rows.find((row) => row.turn_id === "__session__");
    const turns = rows.filter((row) => row.turn_id !== "__session__");
    const turnCost = turns.reduce(
      (sum, row) => sum + Number(row.estimated_usd_micros || 0),
      0,
    );
    const useSession =
      session?.estimated_usd_micros !== null &&
      session?.estimated_usd_micros !== undefined &&
      Number(session.estimated_usd_micros) >= turnCost;
    const selected = useSession ? [session] : turns;
    const sessionMicros = useSession
      ? Number(session.estimated_usd_micros)
      : turnCost;
    ratedModelMicros += Math.ceil(
      (sessionMicros * (100 + markupPercent)) / 100,
    );
    for (const row of selected) {
      inputTokens += Number(row.input_tokens || 0);
      cachedInputTokens += Number(row.cached_input_tokens || 0);
      outputTokens += Number(row.output_tokens || 0);
    }
    unknownModel ||=
      !useSession && turns.some((row) => row.state === "unknown");
    unknownModel ||=
      session?.state === "unknown" &&
      !turns.some((row) => row.state === "estimated");
    pendingModel ||= rows.some((row) => row.state === "pending");
  }
  let workerMicros = 0;
  let unknownWorker = false;
  let workerMinutes = 0;
  const workerAttempts = [];
  for (const row of workerRows.rows as WorkerRow[]) {
    const cost =
      row.worker_estimated_usd_micros === null
        ? workerEstimate(
            row.machine_started_at,
            row.machine_stopped_at ||
              (row.machine_started_at ? new Date() : null),
            row.worker_nanos_per_second === null
              ? null
              : Number(row.worker_nanos_per_second),
          )
        : Number(row.worker_estimated_usd_micros);
    if (cost === null) unknownWorker = true;
    else workerMicros += cost;
    workerMinutes += row.charged_minutes || 0;
    workerAttempts.push({
      attemptId: row.attempt_id,
      machineId: row.machine_id,
      startedAt: row.machine_started_at,
      stoppedAt: row.machine_stopped_at,
      region: row.worker_region,
      size: row.worker_size,
      priceVersion: row.worker_price_version,
      nanosPerSecond:
        row.worker_nanos_per_second === null
          ? null
          : Number(row.worker_nanos_per_second),
      estimatedMicros: cost,
      chargedMinutes: row.charged_minutes,
    });
  }
  const vanilla = nativeExecution(run);
  if (!workerRows.rows.length && !vanilla) unknownWorker = true;
  // The hosted sandbox has no per-session invoice endpoint. The 1 GB rate is
  // $0.03 per 20 minutes, with a five-minute minimum.
  const legacySandboxMicros =
    vanilla && sessionRows.rows.length
      ? Math.max(
          5,
          Math.ceil(
            (Date.parse(run.completedAt || new Date().toISOString()) -
              Date.parse(run.vanillaStartedAt || run.createdAt)) /
              60000,
          ),
        ) * 1500
      : 0;
  // New allocations use the published 20-minute container price. Sum every
  // attempt, including continuations and fix checks. This is an estimate, not an invoice.
  const nativeAllocations = workerRows.rows.filter(
    (row) => row.worker_region === "openai" && row.machine_started_at,
  );
  const sandboxMicros =
    run.execution === "openai_hosted" && modelProvider(run.model) !== "openai"
      ? 0
      : run.execution === "openai_hosted"
        ? nativeAllocations.reduce(
            (total, row) =>
              total +
              Math.max(
                1,
                Math.ceil(
                  (new Date(row.machine_stopped_at || Date.now()).getTime() -
                    new Date(row.machine_started_at).getTime()) /
                    OPENAI_CONTAINER_BLOCK.ms,
                ),
              ) *
                OPENAI_CONTAINER_BLOCK.micros,
            0,
          )
        : legacySandboxMicros;
  const active = !terminalRun(run.state);
  const budgetCents = runCostLimit(run);
  let prepaid;
  let fundedUnknown = false;
  if (run.billing?.usageVersion) {
    const reservation = (
      await store.query(
        "SELECT reserved_usd_micros,charged_usd_micros,uncovered_usd_micros,metering_unknown,settled_at FROM lux_prepaid_reservations WHERE owner=$1 AND run_id=$2",
        [store.owner, run.id],
      )
    ).rows[0];
    const requests = (
      await store.query(
        "SELECT id,ceiling_micros,actual_micros,state,response_id FROM lux_funded_requests WHERE owner=$1 AND run_id=$2 ORDER BY created_at,id",
        [store.owner, run.id],
      )
    ).rows;
    fundedUnknown = requests.some((row) => row.state === "pending");
    prepaid = {
      reservedMicros: Number(reservation?.reserved_usd_micros || 0),
      chargedMicros:
        reservation?.charged_usd_micros === null || !reservation
          ? null
          : Number(reservation.charged_usd_micros),
      uncoveredMicros: Number(reservation?.uncovered_usd_micros || 0),
      settledAt: reservation?.settled_at || null,
      requests: requests.map((row) => ({
        ...row,
        ceiling_micros: Number(row.ceiling_micros),
        actual_micros:
          row.actual_micros === null ? null : Number(row.actual_micros),
      })),
    };
  }
  return {
    currency: "USD" as const,
    externalWorker: !!run.snapshot.agent.connectorId,
    ...(prepaid ? { prepaid } : {}),
    status:
      active ||
      pendingModel ||
      fundedUnknown ||
      workerRows.rows.some((row) => !row.settled_at)
        ? ("pending" as const)
        : unknownModel || unknownWorker
          ? ("incomplete" as const)
          : ("estimated" as const),
    model: {
      estimatedMicros: ratedModelMicros,
      payer:
        run.billing?.modelPayer ??
        (runBillingMode(run) === "prepaid" && run.fixCheck
          ? ("lux" as const)
          : ("customer" as const)),
    },
    worker: {
      estimatedMicros: workerCharge(run, workerMicros),
      payer: run.billing?.usageVersion
        ? ("customer" as const)
        : ("lux" as const),
      chargedMinutes: workerMinutes,
    },
    sandbox: {
      estimatedMicros: sandboxMicros,
      payer:
        runBillingMode(run) === "prepaid"
          ? ("lux" as const)
          : ("customer" as const),
    },
    totalEstimatedMicros:
      ratedModelMicros + workerCharge(run, workerMicros) + sandboxMicros,
    markupPercent,
    tokens: {
      input: inputTokens,
      cachedInput: cachedInputTokens,
      output: outputTokens,
    },
    modelUsage: (modelRows.rows as ModelRow[]).map((row) => ({
      sessionId: row.session_id,
      turnId: row.turn_id === "__session__" ? null : row.turn_id,
      phase: row.phase,
      model: row.model,
      state: row.state,
      tokens: {
        input: row.input_tokens === null ? null : Number(row.input_tokens),
        cachedInput:
          row.cached_input_tokens === null
            ? null
            : Number(row.cached_input_tokens),
        output: row.output_tokens === null ? null : Number(row.output_tokens),
        reasoning:
          row.reasoning_tokens === null ? null : Number(row.reasoning_tokens),
      },
      estimatedMicros:
        row.estimated_usd_micros === null
          ? null
          : Number(row.estimated_usd_micros),
      priceVersion: row.price_version,
    })),
    workerAttempts,
    unknown: [
      ...(unknownModel ? ["Some model usage is unavailable."] : []),
      ...(fundedUnknown
        ? [
            "Provider work has an uncertain result. Reserved credits remain held.",
          ]
        : []),
      ...(unknownWorker ? ["Worker price or runtime is unavailable."] : []),
      "Provider bills do not identify individual Lux runs.",
      "Model prices can differ for cache writes and long-context calls.",
    ],
    meteringUnknown: unknownModel || unknownWorker || fundedUnknown,
    budgetMicros: budgetCents ? budgetCents * 10000 : null,
    budgetKind: budgetCents ? ("projected" as const) : null,
  };
}

export async function accountModelEstimate(
  store: PostgresStore,
  runsStartedSince: Date | null = null,
) {
  return store.query(
    `WITH sessions AS (
         SELECT run_id,session_id,
           max(estimated_usd_micros) FILTER (WHERE turn_id='__session__') AS session_cost,
           coalesce(sum(estimated_usd_micros) FILTER (WHERE turn_id<>'__session__'),0) AS turn_cost,
           bool_or(state='pending') AS pending,
           bool_or(state='unknown') AND
             max(estimated_usd_micros) FILTER (WHERE turn_id='__session__') IS NULL AS unknown
         FROM lux_model_usage WHERE owner=$1 GROUP BY run_id,session_id
       ), rated AS (
         SELECT s.*,
           coalesce((r.data#>>'{billing,markupPercent}')::int,
             CASE WHEN p.run_id IS NOT NULL THEN 30 ELSE 0 END) AS markup_percent
         FROM sessions s
         LEFT JOIN ${billingRunRows} r ON r.owner=$1 AND r.id=s.run_id AND r.kind='run'
         LEFT JOIN lux_prepaid_reservations p ON p.owner=$1 AND p.run_id=s.run_id
         WHERE $2::timestamptz IS NULL OR (r.data->>'createdAt')::timestamptz >= $2
       ) SELECT coalesce(sum(ceil(greatest(coalesce(session_cost,0),turn_cost)::numeric
           * (100+markup_percent)/100)),0)::bigint AS micros,
         count(*) FILTER (WHERE pending)::int AS pending_sessions,
         (SELECT count(*)::int FROM lux_sessions s
           LEFT JOIN sessions u ON u.session_id=s.session_id
           WHERE s.owner=$1 AND (u.session_id IS NULL OR u.unknown))
         + (SELECT count(*)::int FROM sessions u WHERE u.unknown AND NOT EXISTS(SELECT 1 FROM lux_sessions s WHERE s.owner=$1 AND s.session_id=u.session_id))
         + (SELECT COALESCE(sum((a.facts->>'missingUsageSessions')::int),0)::int FROM lux_run_attribution a WHERE a.owner=$1 AND NOT EXISTS(SELECT 1 FROM lux_records r WHERE r.owner=a.owner AND r.kind='run' AND r.id=a.run_id)) AS unknown_sessions
       FROM rated`,
    [store.owner, runsStartedSince],
  );
}

// The saved run fields that monthly totals add up. A deleted run keeps the same
// fields in its financial facts, where missingUsageSessions is also saved.
type CostRun = Pick<
  Run,
  | "createdAt"
  | "completedAt"
  | "vanillaStartedAt"
  | "source"
  | "model"
  | "billing"
  | "fixCheck"
> & {
  missingUsageSessions?: number;
  snapshot?: {
    agent?: Pick<Run["snapshot"]["agent"], "mode">;
    project?: Pick<Run["snapshot"]["project"], "id" | "name">;
  };
};
const costFields = [
  "createdAt",
  "completedAt",
  "vanillaStartedAt",
  "source",
  "model",
  "billing",
  "fixCheck",
  "missingUsageSessions",
] as const satisfies readonly (keyof CostRun)[];

async function attributedCosts(
  store: PostgresStore,
  grouping: "source" | "project",
  projectIds?: string[],
) {
  const month = new Date();
  month.setUTCDate(1);
  month.setUTCHours(0, 0, 0, 0);
  const [runRows, modelRows, workerRows, sessionRows] = await Promise.all([
    store.query(
      // A saved run also holds its task and report. Unpack each run once.
      `SELECT id,jsonb_build_object(${costFields.map((field) => `'${field}',run->'${field}'`).join(",")},
        'snapshot',jsonb_build_object('agent',jsonb_build_object('mode',run#>'{snapshot,agent,mode}'),
          'project',jsonb_build_object('id',run#>'{snapshot,project,id}','name',run#>'{snapshot,project,name}'))) AS data
      FROM (SELECT id,data||'{}'::jsonb AS run FROM ${billingRunRows} r WHERE owner=$1 AND kind='run'
        AND (data->>'createdAt')::timestamptz >= $2 AND ($3::text[] IS NULL OR data#>>'{snapshot,project,id}'=ANY($3)) OFFSET 0) saved`,
      [store.owner, month, projectIds || null],
    ),
    store.query(
      `WITH sessions AS (
        SELECT u.run_id,u.session_id,
          max(estimated_usd_micros) FILTER (WHERE turn_id='__session__') AS session_cost,
          coalesce(sum(estimated_usd_micros) FILTER (WHERE turn_id<>'__session__'),0) AS turn_cost,bool_or(state IN ('unknown','pending')) AS incomplete
        FROM lux_model_usage u JOIN ${billingRunRows} r ON r.owner=u.owner AND r.id=u.run_id AND r.kind='run'
        WHERE u.owner=$1 AND (r.data->>'createdAt')::timestamptz >= $2 AND ($3::text[] IS NULL OR r.data#>>'{snapshot,project,id}'=ANY($3))
        GROUP BY u.run_id,u.session_id
      ) SELECT s.run_id,s.session_cost,s.turn_cost,(s.incomplete AND s.session_cost IS NULL) AS incomplete,
          coalesce((r.data#>>'{billing,markupPercent}')::int,
            CASE WHEN p.run_id IS NOT NULL THEN 30 ELSE 0 END) AS markup_percent
        FROM sessions s JOIN ${billingRunRows} r ON r.owner=$1 AND r.id=s.run_id AND r.kind='run'
        LEFT JOIN lux_prepaid_reservations p ON p.owner=$1 AND p.run_id=s.run_id WHERE $3::text[] IS NULL OR r.data#>>'{snapshot,project,id}'=ANY($3)`,
      [store.owner, month, projectIds || null],
    ),
    store.query(
      `SELECT run_id,worker_estimated_usd_micros,machine_started_at,
      machine_stopped_at,worker_nanos_per_second FROM lux_reservations w
      JOIN ${billingRunRows} r ON r.owner=w.owner AND r.id=w.run_id AND r.kind='run'
      WHERE w.owner=$1 AND (r.data->>'createdAt')::timestamptz >= $2 AND ($3::text[] IS NULL OR r.data#>>'{snapshot,project,id}'=ANY($3))`,
      [store.owner, month, projectIds || null],
    ),
    store.query(
      `SELECT r.id AS run_id,GREATEST((SELECT count(*)::int FROM lux_sessions s WHERE s.owner=r.owner AND s.run_id=r.id),CASE WHEN r.data->>'hasNativeSession'='true' THEN 1 ELSE 0 END) AS count FROM ${billingRunRows} r WHERE r.owner=$1 AND (r.data->>'createdAt')::timestamptz >= $2 AND ($3::text[] IS NULL OR r.data#>>'{snapshot,project,id}'=ANY($3))`,
      [store.owner, month, projectIds || null],
    ),
  ]);
  const runs = runRows.rows as { id: string; data: CostRun }[];
  const byRun = new Map(runs.map((row) => [row.id, row.data]));
  const totals = new Map<
    string,
    {
      key: string;
      name: string;
      runs: number;
      modelEstimatedMicros: number;
      workerEstimatedMicros: number;
      sandboxEstimatedMicros: number;
      incomplete: boolean;
    }
  >();
  const group = (run: CostRun | undefined) =>
    grouping === "source"
      ? run?.source || "unattributed"
      : run?.snapshot?.project?.id || "unattributed";
  for (const row of runs) {
    const source = group(row.data);
    const entry = totals.get(source) || {
      key: source,
      name:
        grouping === "project"
          ? row.data.snapshot?.project?.name || "Deleted project"
          : source,
      runs: 0,
      modelEstimatedMicros: 0,
      workerEstimatedMicros: 0,
      sandboxEstimatedMicros: 0,
      incomplete: false,
    };
    entry.runs++;
    entry.incomplete ||= (row.data.missingUsageSessions || 0) > 0;
    totals.set(source, entry);
  }
  const entryFor = (runId: string) => totals.get(group(byRun.get(runId)));
  for (const row of modelRows.rows) {
    if (!byRun.has(row.run_id)) continue;
    entryFor(row.run_id)!.incomplete ||= !!row.incomplete;
    const micros = Math.max(
      Number(row.session_cost || 0),
      Number(row.turn_cost || 0),
    );
    entryFor(row.run_id)!.modelEstimatedMicros += Math.ceil(
      (micros * (100 + Number(row.markup_percent))) / 100,
    );
  }
  let workerProviderEstimatedMicros = 0;
  for (const row of workerRows.rows) {
    if (!byRun.has(row.run_id)) continue;
    const providerMicros =
      row.worker_estimated_usd_micros === null
        ? workerEstimate(
            row.machine_started_at,
            row.machine_stopped_at ||
              (row.machine_started_at ? new Date() : null),
            row.worker_nanos_per_second === null
              ? null
              : Number(row.worker_nanos_per_second),
          ) || 0
        : Number(row.worker_estimated_usd_micros);
    entryFor(row.run_id)!.incomplete ||=
      row.worker_estimated_usd_micros === null &&
      !!row.machine_started_at &&
      row.worker_nanos_per_second === null;
    workerProviderEstimatedMicros += providerMicros;
    entryFor(row.run_id)!.workerEstimatedMicros += workerCharge(
      byRun.get(row.run_id),
      providerMicros,
    );
  }
  for (const row of sessionRows.rows) {
    const run = byRun.get(row.run_id);
    if (
      !run ||
      modelProvider(run.model ?? undefined) !== "openai" ||
      run.snapshot?.agent?.mode !== "vanilla" ||
      run.fixCheck ||
      !row.count
    )
      continue;
    entryFor(row.run_id)!.sandboxEstimatedMicros +=
      Math.max(
        5,
        Math.ceil(
          (Date.parse(run.completedAt || new Date().toISOString()) -
            Date.parse(run.vanillaStartedAt || run.createdAt)) /
            60000,
        ),
      ) * 1500;
  }
  return {
    month: month.toISOString().slice(0, 7),
    workerProviderEstimatedMicros,
    entries: [...totals.values()],
  };
}

export async function runSourceCosts(store: PostgresStore) {
  const value = await attributedCosts(store, "source");
  return {
    month: value.month,
    workerProviderEstimatedMicros: value.workerProviderEstimatedMicros,
    sources: value.entries.map(
      ({ key, name: _name, incomplete: _incomplete, ...entry }) => ({
        source: key,
        ...entry,
      }),
    ),
  };
}
export async function projectCosts(
  store: PostgresStore,
  projectIds?: string[],
) {
  const value = await attributedCosts(store, "project", projectIds);
  return {
    month: value.month,
    projects: value.entries.map(({ key, ...entry }) => ({
      projectId: key,
      ...entry,
    })),
  };
}

export async function accountCost(store: PostgresStore) {
  const [model, workers, reconciliations] = await Promise.all([
    accountModelEstimate(store),
    store.query(
      `SELECT w.worker_app,w.machine_started_at,w.machine_stopped_at,w.settled_at,
        w.worker_nanos_per_second,w.worker_estimated_usd_micros,r.data->'billing' AS billing
       FROM lux_reservations w JOIN ${billingRunRows} r ON r.owner=w.owner AND r.id=w.run_id AND r.kind='run' WHERE w.owner=$1`,
      [store.owner],
    ),
    store.query(
      `SELECT provider,period_start::text AS period_start,period_end::text AS period_end,
      scope,actual_usd_micros,source,recorded_at
     FROM lux_cost_reconciliations WHERE owner=$1 ORDER BY period_start DESC LIMIT 50`,
      [store.owner],
    ),
  ]);
  let workerEstimatedMicros = 0;
  let unknownAttempts = 0;
  let pendingAttempts = 0;
  for (const row of workers.rows) {
    const cost =
      row.worker_estimated_usd_micros === null
        ? workerEstimate(
            row.machine_started_at,
            row.machine_stopped_at ||
              (row.machine_started_at ? new Date() : null),
            row.worker_nanos_per_second === null
              ? null
              : Number(row.worker_nanos_per_second),
          )
        : Number(row.worker_estimated_usd_micros);
    if (cost === null) unknownAttempts++;
    else workerEstimatedMicros += workerCharge({ billing: row.billing }, cost);
    if (!row.settled_at) pendingAttempts++;
  }
  const billRecords = reconciliations.rows.map((row) => {
    let periodEstimateMicros: number | null = null;
    if (row.provider === "fly") {
      periodEstimateMicros = 0;
      const periodStart = new Date(row.period_start).getTime();
      const periodEnd = new Date(row.period_end).getTime();
      for (const workerRow of workers.rows) {
        if (
          workerRow.worker_app !== row.scope ||
          !workerRow.machine_stopped_at ||
          workerRow.worker_nanos_per_second === null
        )
          continue;
        const start = Math.max(
          periodStart,
          new Date(workerRow.machine_started_at).getTime(),
        );
        const stop = Math.min(
          periodEnd,
          new Date(workerRow.machine_stopped_at).getTime(),
        );
        if (stop > start)
          periodEstimateMicros +=
            workerEstimate(
              new Date(start),
              new Date(stop),
              Number(workerRow.worker_nanos_per_second),
            ) || 0;
      }
    }
    return {
      ...row,
      actual_usd_micros: Number(row.actual_usd_micros),
      period_estimated_usd_micros: periodEstimateMicros,
      unallocated_usd_micros:
        periodEstimateMicros === null
          ? null
          : Number(row.actual_usd_micros) - periodEstimateMicros,
    };
  });
  return {
    currency: "USD" as const,
    modelEstimatedMicros: Number(model.rows[0]!.micros),
    workerEstimatedMicros,
    unknownSessions: model.rows[0]!.unknown_sessions as number,
    pendingSessions: model.rows[0]!.pending_sessions as number,
    unknownAttempts,
    pendingAttempts,
    reconciliations: billRecords,
  };
}
