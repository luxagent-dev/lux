import { verificationLimits } from "./verification-settings.ts";
import type { NativeFixPreparation } from "./native-execution.ts";
import { createHash } from "node:crypto";
import {
  canAssert,
  checkAssertion,
  ensure,
  inScope,
  matches,
  sameEndpoint,
} from "./domain.ts";
import type { Evidence, Finding, Run, Snapshot } from "./domain.ts";
import type { Storage } from "./storage.ts";
import { schemas } from "./tools.ts";

export interface FixPreparation {
  snapshot: Snapshot;
  check: NonNullable<Run["fixCheck"]>;
}

// A read-only review names the exact saved replay; confirmation rejects a changed
// procedure or limit before reserving money or creating a worker.
export function fixReview(
  prepared: FixPreparation | NativeFixPreparation,
  expectedRevision?: string,
) {
  const { snapshot } = prepared;
  const check =
    "nativeCheck" in prepared ? prepared.nativeCheck : prepared.check;
  const revision = createHash("sha256")
    .update(JSON.stringify(prepared))
    .digest("hex")
    .slice(0, 24);
  ensure(
    !expectedRevision || revision === expectedRevision,
    "This fix check changed. Review the target and limits again.",
    409,
  );
  return {
    findingId: check.findingId,
    sourceRunId: check.sourceRunId,
    name: snapshot.agent.name,
    target: snapshot.project.origin,
    maxMinutes: snapshot.agent.maxMinutes,
    maxCostCents: snapshot.agent.maxCostCents,
    revision,
  };
}
export type FixReview = ReturnType<typeof fixReview> & {
  threadUrl?: string | null;
};

type ResolutionFinding = Pick<
  Finding,
  | "id"
  | "status"
  | "duplicateOf"
  | "createdAt"
  | "observedAt"
  | "verifiedAt"
  | "verificationAutoAttemptedAt"
>;
// Whether this run is the finding's automatic second check. Admission saves the
// run and then this time together, and allows no earlier check, so any check
// made later was asked for, usually to confirm a fix.
export const isSecondCheck = (
  finding: Pick<Finding, "verificationAutoAttemptedAt">,
  run: Pick<Run, "createdAt">,
) =>
  !!finding.verificationAutoAttemptedAt &&
  run.createdAt <= finding.verificationAutoAttemptedAt;
export type ResolutionRun = Pick<
  Run,
  "id" | "createdAt" | "updatedAt" | "state" | "uncertainWrite" | "fixResult"
> & { fixCheck?: { findingId: string }; nativeCheck?: { findingId: string } };
// The finding a run checks, native or legacy. Matches an index.
export const checkedFindingSql =
  "COALESCE(data->'nativeCheck'->>'findingId',data->'fixCheck'->>'findingId')";
// A ResolutionRun in SQL, without the run's report, prompts and task.
export const resolutionRunSql = `jsonb_strip_nulls(jsonb_build_object(
  'id',data->'id','createdAt',data->'createdAt','updatedAt',data->'updatedAt',
  'state',data->'state','uncertainWrite',data->'uncertainWrite','fixResult',data->'fixResult',
  'fixCheck',jsonb_build_object('findingId',${checkedFindingSql})))`;

// findingResolutions in SQL, for a finding row `f` that SQL filters on. Keep
// the two in step: the latest valid check of the finding or its duplicates
// decides, unless the bug was seen again after it. Text compares use "C" to
// match JavaScript string order. Other statuses keep their stored value.
// The time the bug was last seen and its latest valid fix check, for `f`.
const lastSeenSql = (f: string) =>
  `(SELECT max(COALESCE(o.data->>'observedAt',o.data->>'verifiedAt',o.data->>'createdAt') COLLATE "C")
        FROM lux_records o WHERE o.owner=${f}.owner AND o.kind='finding'
          AND (o.id=${f}.id OR o.data->>'duplicateOf'=${f}.id::text)
          AND o.data->>'status' IN ('confirmed','suspected','duplicate'))`;
const latestCheckSql = (f: string) => {
  const group = `SELECT o.id::text FROM lux_records o WHERE o.owner=${f}.owner AND o.kind='finding' AND (o.id=${f}.id OR o.data->>'duplicateOf'=${f}.id::text)`;
  return `(SELECT 1) one LEFT JOIN LATERAL (
      SELECT r.data#>>'{fixResult,status}' AS status,
        COALESCE(r.data#>>'{fixResult,observedAt}',r.data->>'updatedAt',r.data->>'createdAt') COLLATE "C" AS checked_at
      FROM lux_records r WHERE r.owner=${f}.owner AND r.kind='run'
        AND COALESCE(r.data->'nativeCheck'->>'findingId',r.data->'fixCheck'->>'findingId') IN (${group})
        AND r.data->>'state'='completed' AND r.data->>'uncertainWrite' IS DISTINCT FROM 'true'
        AND jsonb_typeof(r.data->'fixResult')='object'
      ORDER BY checked_at DESC LIMIT 1) c ON true`;
};
export const findingResolutionSql = (f: string) =>
  `(CASE WHEN ${f}.data->>'status' NOT IN ('confirmed','suspected') THEN ${f}.data->>'resolution' ELSE (
    SELECT CASE WHEN c.status IS NULL THEN 'open'
      WHEN ${lastSeenSql(f)} > c.checked_at THEN 'still_failing'
      ELSE c.status END
    FROM ${latestCheckSql(f)}) END)`;
// The parts of the same rule for a query that groups a workspace's findings and
// runs itself, so that it reads each of them once.
// When a finding was last seen. NULL for a status that does not count.
export const findingSeenAtSql = `CASE WHEN data->>'status' IN ('confirmed','suspected','duplicate')
  THEN COALESCE(data->>'observedAt',data->>'verifiedAt',data->>'createdAt') END COLLATE "C"`;
// The finding a run checks, and when with its result. The largest `checked` is
// the latest. NULL unless the check is valid.
export const fixCheckColumnsSql = `${checkedFindingSql} AS finding_id,
  CASE WHEN ${checkedFindingSql} IS NOT NULL AND data->>'state'='completed'
    AND data->>'uncertainWrite' IS DISTINCT FROM 'true' AND jsonb_typeof(data->'fixResult')='object'
  THEN ARRAY[COALESCE(data#>>'{fixResult,observedAt}',data->>'updatedAt',data->>'createdAt'),
    data#>>'{fixResult,status}'] COLLATE "C" END AS checked`;
// When the check behind a 'fixed' findingResolutionSql ran, as ISO text.
export const fixedAtSql = (checked: string, seenAt: string) =>
  `CASE WHEN (${checked})[2]='fixed' AND NOT COALESCE(${seenAt}>(${checked})[1],false)
    THEN (${checked})[1] END`;

export function findingResolutions<T extends ResolutionFinding>(
  findings: T[],
  runs: ResolutionRun[],
): (T & Partial<Finding>)[] {
  const groups = new Map<string, T[]>();
  for (const f of findings) {
    if (!["confirmed", "suspected", "duplicate"].includes(f.status)) continue;
    const id = f.duplicateOf || f.id;
    const group = groups.get(id) || [];
    group.push(f);
    groups.set(id, group);
  }
  const originals = new Map(findings.map((f) => [f.id, f.duplicateOf || f.id]));
  const checks = new Map<string, ResolutionRun[]>();
  for (const run of runs) {
    const check = run.nativeCheck || run.fixCheck;
    if (!check) continue;
    const id = originals.get(check.findingId) || check.findingId;
    const list = checks.get(id) || [];
    list.push(run);
    checks.set(id, list);
  }
  const time = (f: T) => f.observedAt || f.verifiedAt || f.createdAt;
  const states = new Map<string, Partial<Finding>>();
  for (const [id, group] of groups) {
    const latest = group.reduce((a, b) => (time(a) > time(b) ? a : b));
    const attempts = (checks.get(id) || []).sort((a, b) =>
      b.createdAt.localeCompare(a.createdAt),
    );
    const valid = attempts
      .filter(
        (r) => r.state === "completed" && !r.uncertainWrite && r.fixResult,
      )
      .sort((a, b) =>
        (b.fixResult!.observedAt || b.updatedAt || b.createdAt).localeCompare(
          a.fixResult!.observedAt || a.updatedAt || a.createdAt,
        ),
      );
    const check = valid[0];
    const checkedAt =
      check &&
      (check.fixResult!.observedAt || check.updatedAt || check.createdAt);
    const verified = valid.find((r) => r.fixResult!.status === "still_failing");
    const fixed = valid.find((r) => r.fixResult!.status === "fixed");
    const root = group.find((item) => item.id === id);
    const second = root && valid.find((run) => isSecondCheck(root, run));
    states.set(id, {
      resolution: check
        ? time(latest) > checkedAt!
          ? "still_failing"
          : check.fixResult!.status
        : "open",
      fixRunId: attempts[0]?.id,
      ...(verified
        ? {
            verifiedAt:
              verified.fixResult!.observedAt ||
              verified.updatedAt ||
              verified.createdAt,
            verificationRunId: verified.id,
          }
        : {}),
      fixedAt:
        fixed &&
        (fixed.fixResult!.observedAt || fixed.updatedAt || fixed.createdAt),
      occurrenceCount: group.length,
      lastObservedAt: time(latest),
      latestOccurrenceId: latest.id,
      ...(second
        ? {
            secondCheck: {
              runId: second.id,
              result:
                second.fixResult!.status === "fixed"
                  ? "not_reproduced"
                  : "reproduced",
            },
          }
        : {}),
    });
  }
  return findings.map((f) => ({ ...f, ...states.get(f.duplicateOf || f.id) }));
}

export async function prepareFix(
  store: Storage,
  findingId: string,
): Promise<FixPreparation> {
  const original = await store.get("finding", findingId);
  ensure(
    original.status === "confirmed",
    "Only confirmed findings can be checked.",
    409,
  );
  const history = await store.findingHistory(original.projectId, [original.id]);
  const resolved = findingResolutions(history.findings, history.runs).find(
    (f) => f.id === original.id,
  )!;
  const finding =
    history.findings.find((f) => f.id === resolved.latestOccurrenceId) ||
    original;
  const source = await store.get("run", finding.runId);
  ensure(finding.assertion, "A fix check needs a saved assertion.");
  const assertion = finding.assertion;
  ensure(
    ["completed", "stopped"].includes(source.state),
    "Finish the original run and cleanup first.",
    409,
  );
  ensure(
    !(await store.forRun("resource", source.id)).some(
      (r) => r.state !== "complete",
    ),
    "Original cleanup is incomplete.",
    409,
  );
  const metadata = await store.forRun("evidence", source.id, false);
  const contexts = new Set(
    metadata
      .filter((e) => finding.evidenceIds.includes(e.id) && e.phase === "verify")
      .map((e) => e.contextId),
  );
  const evidence = await Promise.all(
    metadata
      .filter((e) => e.phase === "verify" && contexts.has(e.contextId))
      .map(async (e) => store.hydrate(e)),
  );
  const targets = evidence.filter(
    (e) =>
      finding.evidenceIds.includes(e.id) &&
      e.phase === "verify" &&
      (String(e.observation.url).startsWith("mcp:") ||
      String(e.observation.url).startsWith("command://")
        ? e.observation.url === finding.surface
        : sameEndpoint(
            String(e.observation.url),
            finding.surface,
            source.snapshot.project.origin,
          )) &&
      canAssert(e, assertion) &&
      (!finding.method || e.action.method === finding.method) &&
      !checkAssertion(e, assertion),
  );
  ensure(
    targets.length,
    "Saved failing verification evidence is unavailable.",
    409,
  );
  let reason = "The saved procedure cannot be replayed safely.";
  for (const target of targets) {
    try {
      const prepared = prepareProcedure(source, finding, evidence, target);
      prepared.check.findingId = original.id;
      prepared.snapshot.agent = {
        ...prepared.snapshot.agent,
        ...verificationLimits(
          source.snapshot.agent,
          await store.get("project", original.projectId),
        ),
      };
      return prepared;
    } catch (error) {
      reason = error instanceof Error ? error.message : reason;
    }
  }
  ensure(false, reason, 409);
}

function prepareProcedure(
  source: Run,
  finding: Finding,
  evidence: Evidence[],
  target: Evidence,
): FixPreparation {
  const context = evidence.filter(
    (e) => e.contextId === target.contextId && e.phase === "verify",
  );
  let end = context.findIndex((e) => e.id === target.id);
  if (target.kind === "browser_network") {
    end = context.findIndex((e, i) => i > end && e.kind === "browser");
    ensure(
      end >= 0,
      "The browser action for the saved response is missing.",
      409,
    );
  }
  const records = context.slice(0, end + 1);
  const steps: NonNullable<Run["fixCheck"]>["steps"] = records
    .filter((e) => e.kind !== "browser_network")
    .map((e) => {
      ensure(
        ["http", "browser", "mcp", "computer"].includes(e.kind),
        "Unsupported saved action.",
        409,
      );
      ensure(
        !JSON.stringify(e.action).includes("[redacted]"),
        "Saved inputs were removed. Record a fresh failing procedure before checking this fix.",
        409,
      );
      const kind = e.kind as "http" | "browser" | "mcp" | "computer";
      const schema =
        kind === "http"
          ? schemas.http_request
          : kind === "browser"
            ? schemas.browser
            : kind === "mcp"
              ? schemas.mcp
              : schemas.computer;
      // The worker transport stores omitted optional fields as null. Normalize only
      // those fields; required fields and nested MCP argument values keep their meaning.
      const fields = schema.shape as Record<string, { isOptional(): boolean }>;
      const action = schema.parse(
        Object.fromEntries(
          Object.entries(e.action).filter(
            ([key, value]) => value !== null || !fields[key]?.isOptional(),
          ),
        ),
      );
      ensure(
        !("cleanup" in action && action.cleanup),
        "A resource-creation procedure needs fresh cleanup identifiers; it cannot be replayed automatically.",
        409,
      );
      if (kind === "mcp") {
        const args = schemas.mcp.parse(action);
        const connection = source.snapshot.project.mcps.find(
          (c) => c.name === args.connection,
        );
        ensure(
          connection &&
            (!args.tool || connection.readOnlyTools.includes(args.tool)),
          "A writing MCP procedure cannot be replayed automatically.",
          409,
        );
      }
      if (kind === "computer") {
        const args = schemas.computer.parse(action);
        ensure(
          source.snapshot.agent.software?.commands[args.command],
          "The saved software command is outside the approved plan.",
          409,
        );
      }
      return {
        kind,
        action: {
          ...action,
          ...(kind !== "mcp" ? { identity: "fix-check" } : {}),
        },
      };
    });
  ensure(
    steps.length > 0 && steps.length <= 40,
    "The saved procedure must contain 1 to 40 actions.",
    409,
  );
  if (steps.some((s) => s.kind === "browser"))
    ensure(
      steps[0]?.kind === "browser" && steps[0].action.action === "navigate",
      "A fresh browser procedure must start with navigation.",
      409,
    );
  const rules: Snapshot["agent"]["rules"] = source.snapshot.agent.rules
    .filter((r) => r.purpose === "support")
    .map((r) => ({
      ...r,
      methods: r.methods.filter((m) => ["GET", "HEAD", "OPTIONS"].includes(m)),
    }))
    .filter((r) => r.methods.length > 0);
  for (const record of records) {
    if (record.kind === "mcp" || record.kind === "computer") continue;
    const url = String(record.action.url || record.observation.url);
    const method = String(record.action.method || "GET");
    ensure(
      inScope(url, method, source.snapshot),
      "The saved action is outside the original scope.",
      409,
    );
    const path = new URL(url, source.snapshot.project.origin).pathname;
    const rule = source.snapshot.agent.rules.find(
      (r) => matches(path, r.path) && r.methods.includes(method as never),
    )!;
    ensure(
      ["GET", "HEAD", "OPTIONS"].includes(method) || rule.effect === "session",
      "Resource writes need fresh cleanup identifiers; this procedure cannot be replayed automatically.",
      409,
    );
    if (
      !rules.some((r) => r.path === path && r.methods.includes(method as never))
    )
      rules.push({
        ...rule,
        path,
        methods: [method as (typeof rule.methods)[number]],
      });
  }
  const snapshot: Snapshot = {
    project: source.snapshot.project,
    agent: {
      ...source.snapshot.agent,
      rules,
      mcpTools: [
        ...new Set(
          steps
            .filter((s) => s.kind === "mcp" && s.action.tool)
            .map((s) => `${s.action.connection}/${s.action.tool}`),
        ),
      ],
      task: `Verify the saved failing procedure only. ${finding.steps}`,
      intervalMinutes: 0,
      cronExpression: undefined,
      maxMinutes: Math.min(10, source.snapshot.agent.maxMinutes),
    },
  };
  return {
    snapshot,
    check: {
      findingId: finding.id,
      sourceRunId: source.id,
      assertion: finding.assertion!,
      sourceContext: target.contextId,
      target: {
        kind: target.kind,
        url: String(target.observation.url),
        method: target.action.method as string | undefined,
      },
      steps,
    },
  };
}

export function matchingFixEvidence(run: Run, evidence: Evidence): boolean {
  const check = run.fixCheck!;
  return (
    evidence.runId === run.id &&
    evidence.phase === "verify" &&
    evidence.contextId === run.fixContext &&
    evidence.contextId !== check.sourceContext &&
    evidence.kind === check.target.kind &&
    evidence.observation.url === check.target.url &&
    (!check.target.method || evidence.action.method === check.target.method) &&
    canAssert(evidence, check.assertion)
  );
}
