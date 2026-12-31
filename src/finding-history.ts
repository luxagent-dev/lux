import * as z from "zod";
import {
  canAssert,
  canPropose,
  checkAssertion,
  ensure,
  inScope,
  redact,
} from "./domain.ts";
import type { Finding, Run } from "./domain.ts";
import type { Storage } from "./storage.ts";
import { findingResolutions } from "./fix-check.ts";
import type { ResolutionRun } from "./fix-check.ts";
import { softwareSurface } from "./software-plan.ts";
import { projectRepository, repositoryUrl } from "./repository-address.ts";

import {
  knownFindingsSchema,
  verdictSchema,
  groupingSchema,
} from "./finding-inputs.ts";
import type { KnownFindingsQuery, FindingVerdict } from "./finding-inputs.ts";
export {
  knownFindingsSchema,
  verdictSchema,
  groupingSchema,
} from "./finding-inputs.ts";
export type { KnownFindingsQuery, FindingVerdict } from "./finding-inputs.ts";
// The runs that found or checked a bug, with only the fields its history needs.
export type HistoryRun = ResolutionRun & {
  snapshot: { agent: Pick<Run["snapshot"]["agent"], "role"> };
};
export type FindingHistory = { findings: Finding[]; runs: HistoryRun[] };
export interface KnownFinding {
  status: Finding["status"];
  id: string;
  title: string;
  surface: string;
  expected: string;
  actual: string;
  role: string;
  method?: string;
  basis: string;
  steps: string;
  truncated: boolean;
  resolution: NonNullable<Finding["resolution"]>;
  lastObservedAt: string;
  occurrenceCount: number;
  // The team's reason for closing this as intended behavior.
  notABug?: string;
}
export interface KnownFindings {
  revision: number;
  findings: KnownFinding[];
  nextCursor?: number;
  incomplete: boolean;
}
export type FinalizedFinding =
  | Finding
  | { reviewRequired: true; history: KnownFindings; instruction: string };

export async function bumpFindingRevision(store: Storage, projectId: string) {
  const project = await store.get("project", projectId);
  await store.update("project", projectId, {
    findingRevision: (project.findingRevision || 0) + 1,
  });
}
function visible(run: Run, finding: Finding) {
  const repository = projectRepository(run.snapshot.project);
  if (repository)
    return finding.surface.startsWith(`${repositoryUrl(repository)}/`);
  if (finding.surface.startsWith("command://"))
    return Boolean(
      run.snapshot.agent.software?.commands.some(
        (command) =>
          softwareSurface(
            run.snapshot.agent.software!,
            command.program,
            command.prefix,
          ) === finding.surface,
      ),
    );
  return finding.surface.startsWith("mcp:")
    ? run.snapshot.agent.mcpTools.includes(finding.surface.slice(4))
    : run.snapshot.agent.rules.some(
        (rule) =>
          rule.purpose === "test" &&
          rule.methods.some(
            (method) =>
              (!finding.method || finding.method === method) &&
              inScope(finding.surface, method, run.snapshot, true),
          ),
      );
}

// Call these operations within the store's account transaction. Model calls stay outside it.
export async function readKnownFindings(
  store: Storage,
  runId: string,
  raw: KnownFindingsQuery,
): Promise<KnownFindings> {
  const input = knownFindingsSchema.parse(raw);
  const run = await store.get("run", runId);
  const project = await store.get("project", run.snapshot.project.id);
  const revision = project.findingRevision || 0;
  ensure(
    !input.cursor || input.revision === revision,
    "Bug history changed. Read the first page again.",
    409,
  );
  const candidate = run.candidateId
    ? await store.get("finding", run.candidateId)
    : undefined;
  const rows = await store.searchFindingRoots(project.id, {
    ...input,
    fingerprint: candidate?.fingerprint,
  });
  const page = rows.slice(0, 10);
  const history = await store.findingHistory(
    project.id,
    page.map((f) => f.id),
  );
  const resolved = findingResolutions(history.findings, history.runs);
  const byId = new Map(resolved.map((f) => [f.id, f]));
  const runs = new Map(history.runs.map((r) => [r.id, r]));
  const findings = page.flatMap((root) => {
    const f = visible(run, root)
      ? root
      : history.findings.find(
          (child) => child.duplicateOf === root.id && visible(run, child),
        );
    if (!f) return [];
    const item = byId.get(root.id) || root;
    const limit = input.findingId ? 12000 : 700;
    return [
      {
        id: root.id,
        status: root.status,
        title: f.title.slice(0, limit),
        surface: f.surface.slice(0, limit),
        expected: f.expected.slice(0, limit),
        actual: f.actual.slice(0, limit),
        basis: f.basis.slice(0, limit),
        steps: f.steps.slice(0, limit),
        method: f.method,
        truncated: [
          f.title,
          f.surface,
          f.expected,
          f.actual,
          f.basis,
          f.steps,
        ].some((value) => value.length > limit),
        role: (runs.get(f.runId)?.snapshot.agent.role || "Unknown").slice(
          0,
          200,
        ),
        resolution: item.resolution || "open",
        lastObservedAt: item.lastObservedAt || f.verifiedAt || f.createdAt,
        occurrenceCount: item.occurrenceCount || 1,
        ...(root.notABugReason
          ? { notABug: root.notABugReason.slice(0, limit) }
          : {}),
      },
    ];
  });
  if (run.phase === "verify") {
    const seen =
      run.findingReview?.revision === revision &&
      run.findingReview.candidateId === run.candidateId
        ? run.findingReview.ids
        : [];
    const complete =
      run.findingReview?.revision === revision &&
      run.findingReview.candidateId === run.candidateId
        ? run.findingReview.completeIds
        : [];
    await store.update("run", run.id, {
      findingReview: {
        revision,
        candidateId: run.candidateId,
        completeIds: [
          ...new Set([
            ...complete,
            ...findings.filter((f) => !f.truncated).map((f) => f.id),
          ]),
        ].slice(-500),
        ids: [...new Set([...seen, ...findings.map((f) => f.id)])].slice(-500),
      },
    });
  }
  return {
    revision,
    findings,
    incomplete: rows.length > 10,
    ...(rows.length > 10 ? { nextCursor: (input.cursor || 0) + 10 } : {}),
  };
}

export async function finalizeFinding(
  store: Storage,
  runId: string,
  raw: FindingVerdict,
): Promise<FinalizedFinding> {
  const args = verdictSchema.parse(raw);
  const run = await store.get("run", runId);
  ensure(run.phase === "verify" && run.candidateId, "No candidate to verify.");
  ensure(
    ["verifying", "running"].includes(run.state),
    "This run is not accepting a verdict.",
    409,
  );
  const finding = await store.get("finding", run.candidateId);
  ensure(
    finding.runId === run.id && finding.projectId === run.snapshot.project.id,
    "Finding is outside this run.",
    403,
  );
  if (finding.status !== "candidate") return finding;
  const evidence = await Promise.all(
    args.evidenceIds.map(async (id) => store.get("evidence", id)),
  );
  ensure(
    evidence.every((e) => e.runId === run.id),
    "Evidence belongs to another run.",
  );
  let verifiedAt: string | undefined;
  let observedAt: string | undefined;
  let regressionOf: string | undefined;
  let verifiedReport: Pick<Finding, "actual" | "steps"> | undefined;
  if (args.decision === "confirmed") {
    ensure(finding.assertion, "Confirmation needs a saved assertion.");
    const assertion = finding.assertion;
    ensure(
      args.actual && args.steps,
      "Confirmation requires the freshly reproduced actual result and reproduction steps.",
    );
    verifiedReport = { actual: args.actual, steps: args.steps };
    const original = await Promise.all(
      finding.evidenceIds.map(async (id) => store.get("evidence", id)),
    );
    ensure(
      original.every((e) => e.runId === run.id),
      "Evidence belongs to another run.",
    );
    ensure(visible(run, finding), "Finding is outside the test scope.", 403);
    const surface = new URL(finding.surface, run.snapshot.project.origin);
    const atSurface = (url: unknown) => {
      if (typeof url !== "string") return false;
      if (
        finding.surface.startsWith("command://") ||
        finding.surface.startsWith("mcp:")
      )
        return url === finding.surface;
      const observed = new URL(url, run.snapshot.project.origin);
      return (
        observed.origin === surface.origin &&
        observed.pathname === surface.pathname
      );
    };
    const originalFailures = original.filter(
      (e) =>
        atSurface(e.observation.url) &&
        canPropose(e, assertion) &&
        (!finding.method || e.action.method === finding.method) &&
        !checkAssertion(e, assertion),
    );
    ensure(
      originalFailures.length,
      "Original evidence must fail the saved assertion at the finding surface.",
    );
    const failures = evidence.filter(
      (e) =>
        atSurface(e.observation.url) &&
        canAssert(e, assertion) &&
        (!finding.method || e.action.method === finding.method) &&
        e.phase === "verify" &&
        !original.some((o) => o.contextId === e.contextId) &&
        originalFailures.some(
          (o) =>
            o.kind === e.kind ||
            (["http", "browser_network"].includes(o.kind) &&
              ["http", "browser_network"].includes(e.kind)),
        ) &&
        !checkAssertion(e, assertion),
    );
    ensure(
      failures.length,
      "Confirmation requires new matching evidence from a separate verification context.",
    );
    verifiedAt = new Date().toISOString();
    observedAt = failures
      .map((e) => e.createdAt)
      .sort()
      .at(-1)!;
    const project = await store.get("project", finding.projectId);
    const revision = project.findingRevision || 0;
    ensure(
      args.knownFindingsRevision !== undefined &&
        run.findingReview?.revision === args.knownFindingsRevision &&
        run.findingReview.candidateId === finding.id,
      "Read known_findings before confirming a defect.",
      409,
    );
    if (args.knownFindingsRevision !== revision) {
      const retries = (finding.comparisonRetries || 0) + 1;
      await store.update("finding", finding.id, { comparisonRetries: retries });
      if (retries <= 2)
        return {
          reviewRequired: true,
          history: await readKnownFindings(store, run.id, {
            surface: finding.surface,
            query: finding.title.slice(0, 300),
          }),
          instruction:
            "Bug history changed during verification. Compare the current reports and submit the verdict again. Reuse your saved reproduction evidence. Read further known_findings pages if needed.",
        };
      return store.update("finding", finding.id, {
        status: "unresolved",
        verification:
          "Bug history changed during three comparison attempts. Saved evidence remains available; review the candidate before publishing it.",
        evidenceIds: [
          ...new Set([...finding.evidenceIds, ...args.evidenceIds]),
        ],
      });
    }
    if (args.duplicateOf) {
      ensure(
        args.duplicateReason,
        "Explain why the reports describe the same defect.",
      );
      ensure(
        run.findingReview.completeIds.includes(args.duplicateOf),
        "Read the complete known finding with findingId before linking it.",
        409,
      );
      const root = await store.get("finding", args.duplicateOf);
      ensure(
        root.id !== finding.id &&
          root.status === "confirmed" &&
          !root.duplicateOf &&
          root.projectId === finding.projectId &&
          run.findingReview.ids.includes(root.id),
        "Select a known original finding in this project's test scope.",
        403,
      );
      const history = await store.findingHistory(finding.projectId, [root.id]);
      ensure(
        history.findings.some((f) => visible(run, f)),
        "Original bug is outside this run's test scope.",
        403,
      );
      const current = findingResolutions(history.findings, history.runs).find(
        (f) => f.id === root.id,
      )!;
      if (
        current.resolution === "fixed" &&
        current.fixedAt &&
        observedAt > current.fixedAt
      )
        regressionOf = root.id;
    } else
      ensure(
        !args.duplicateReason,
        "A duplicate reason needs an original finding.",
      );
  } else
    ensure(
      !args.duplicateOf && !args.duplicateReason,
      "Only verified observations can be linked to an existing bug.",
    );
  const updated = await store.update("finding", finding.id, {
    status:
      args.decision === "confirmed" && args.duplicateOf
        ? "duplicate"
        : args.decision,
    verification:
      run.sessionId === run.explorerSessionId
        ? `Reproduced by the testing agent. ${args.explanation}`
        : args.explanation,
    ...verifiedReport,
    evidenceIds: [...new Set([...finding.evidenceIds, ...args.evidenceIds])],
    ...(verifiedAt ? { verifiedAt, observedAt } : {}),
    ...(args.duplicateOf
      ? { duplicateOf: args.duplicateOf, duplicateReason: args.duplicateReason }
      : {}),
    ...(regressionOf ? { regressionOf } : {}),
  });
  if (args.decision === "confirmed")
    await bumpFindingRevision(store, finding.projectId);
  return updated;
}

export async function groupFinding(
  store: Storage,
  id: string,
  raw: z.infer<typeof groupingSchema>,
) {
  const input = groupingSchema.parse(raw);
  input.reason = redact(input.reason);
  return store.transaction(async () => {
    const finding = await store.get("finding", id);
    ensure(
      ["confirmed", "suspected", "duplicate"].includes(finding.status),
      "Only reported bugs can be linked.",
      409,
    );
    if (
      finding.duplicateOf === input.duplicateOf &&
      finding.duplicateReason === input.reason
    )
      return finding;
    if (input.duplicateOf) {
      const root = await store.get("finding", input.duplicateOf);
      ensure(
        root.id !== id &&
          root.projectId === finding.projectId &&
          ["confirmed", "suspected"].includes(root.status) &&
          !root.duplicateOf,
        "Select another original finding from the same project.",
        409,
      );
      const history = await store.findingHistory(finding.projectId, [id]);
      for (const child of history.findings.filter((f) => f.duplicateOf === id))
        await store.update("finding", child.id, {
          duplicateOf: root.id,
          regressionOf: undefined,
        });
    } else
      ensure(
        finding.duplicateOf,
        "This finding is already an original report.",
        409,
      );
    const updated = await store.update("finding", id, {
      // A testing agent's own report was never confirmed separately. It always
      // carries a suggested fix, which older confirmed findings do not.
      status: input.duplicateOf
        ? "duplicate"
        : finding.suggestedFix
          ? "suspected"
          : "confirmed",
      duplicateOf: input.duplicateOf || undefined,
      duplicateReason: input.duplicateOf ? input.reason : undefined,
      regressionOf: undefined,
    });
    await bumpFindingRevision(store, finding.projectId);
    await store.event(
      finding.runId,
      `Bug grouping changed for ${id}: ${input.duplicateOf ? `linked to ${input.duplicateOf}` : "separate bug"}. Reason: ${input.reason}`,
    );
    return updated;
  });
}
