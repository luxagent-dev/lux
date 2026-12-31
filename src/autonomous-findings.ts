import { repeatedBug } from "./known-bugs.ts";
import { agentReportJSON, redactReport } from "./agent-report.ts";
import { codeReader, quotedCodeSchema } from "./code-evidence.ts";
import { codeUrl } from "./repository-address.ts";
import { findingResolutions } from "./fix-check.ts";
import { softwareSurfaces } from "./software-plan.ts";
import { eachTogether } from "./settled.ts";
import * as z from "zod";
import { ensure, fingerprint, inScope, UserError } from "./domain.ts";
import type { CodeExcerpt, Evidence, Run, Finding } from "./domain.ts";
import type { BugSuggestion } from "./bug-suggestions.ts";
export type { BugSuggestion } from "./bug-suggestions.ts";
import type { StagedEvidence, Storage } from "./storage.ts";

const text = z.string().trim().min(1).max(4000);
export const autonomousReportSchema = z
  .object({
    findings: z
      .array(
        z
          .object({
            title: z.string().trim().min(1).max(200),
            severity: z.enum(["none", "low", "medium", "high", "critical"]),
            surface: text,
            impact: text,
            expected: text,
            actual: text,
            steps: text,
            suggestedFix: text,
            evidence: text,
            evidenceIds: z.array(z.string().uuid()).max(10).default([]),
          })
          .strict(),
      )
      .max(50),
    blockers: z.array(text).max(10),
  })
  .strict();

// Existing sessions can still return the previous contract. New sessions cannot
// write a browser URL: the primary observation owns that fact.
export const evidenceReportSchema = autonomousReportSchema.extend({
  findings: z
    .array(
      autonomousReportSchema.shape.findings.element.extend({
        surface: text.regex(/^(?:mcp:|command:\/\/)/).nullable(),
        primaryEvidenceId: z.string().uuid().nullable(),
      }),
    )
    .max(50),
});

// A run that knows earlier bugs also names the one each finding repeats.
export const knownBugsReportSchema = evidenceReportSchema.extend({
  findings: z
    .array(
      evidenceReportSchema.shape.findings.element.extend({
        duplicateOf: z.string().uuid().nullable(),
      }),
    )
    .max(50),
});

// A bug hunt also says what it reached, so the next run of it can start with
// the rest.
const flow = text.max(120);
export const huntReportSchema = knownBugsReportSchema.extend({
  coverage: z
    .object({ tested: z.array(flow).max(20), notTested: z.array(flow).max(20) })
    .strict(),
  // Agents list small gaps as blockers whatever the wording says, and a run
  // that could not sign in still lists areas as tested. So Lux asks.
  blockersStoppedTesting: z
    .boolean()
    .describe(
      "True only if the blockers kept you from testing most of the task, such as a failed sign-in. False if you tested most of it, or there are no blockers.",
    ),
});
// Sessions that started before the question was added do not answer it. Agents
// leave out duplicateOf when a bug is new, which must not lose the report.
const receivedHuntReportSchema = huntReportSchema
  .partial({ blockersStoppedTesting: true })
  .extend({
    findings: z
      .array(
        huntReportSchema.shape.findings.element.partial({ duplicateOf: true }),
      )
      .max(50),
  });

// A repository run has no running app to observe. Its findings quote the code,
// and Lux reads the quoted lines itself before it saves them.
export const investigationReportSchema = huntReportSchema.extend({
  findings: z
    .array(
      huntReportSchema.shape.findings.element
        .omit({ surface: true, primaryEvidenceId: true, evidenceIds: true })
        .extend({
          rootCause: text,
          code: z.array(quotedCodeSchema).min(1).max(4),
        }),
    )
    .max(50),
});

const receivedInvestigationReportSchema = investigationReportSchema.extend({
  findings: z
    .array(
      investigationReportSchema.shape.findings.element.partial({
        duplicateOf: true,
      }),
    )
    .max(50),
});

// A preview run also says what it covered, for the pull request comment.
export const previewReportSchema = evidenceReportSchema.extend({
  findings: z
    .array(
      evidenceReportSchema.shape.findings.element.extend({
        stepEvidenceIds: z.array(z.string().uuid()).max(6),
      }),
    )
    .max(50),
  tested: z
    .array(z.object({ flow, result: z.enum(["works", "bug"]) }).strict())
    .max(20),
  notTested: z
    .array(z.object({ flow, reason: text.max(200) }).strict())
    .max(20),
  earlierFindings: z
    .array(
      z
        .object({
          id: z.string().uuid(),
          status: z.enum(["fixed", "still_failing", "not_checked"]),
          evidenceId: z.string().uuid().nullable(),
        })
        .strict(),
    )
    .max(20),
});

type Report =
  | z.infer<typeof autonomousReportSchema>
  | z.infer<typeof previewReportSchema>
  | z.infer<typeof evidenceReportSchema>
  | z.infer<typeof knownBugsReportSchema>
  | z.infer<typeof receivedHuntReportSchema>
  | z.infer<typeof receivedInvestigationReportSchema>;
type ReportFinding = Report["findings"][number];
function worthwhileAssessment(
  finding: ReportFinding,
): finding is ReportFinding & { severity: Finding["severity"] } {
  return finding.severity !== "none";
}

// Agents miss length limits. Extra text is cut, because rejecting the report
// would lose every bug in it. Findings are never dropped.
function parseShortened<T>(schema: z.ZodType<T>, json: unknown): T {
  const first = schema.safeParse(json);
  if (first.success) return first.data;
  const shortened: unknown = structuredClone(json);
  type Node = Record<PropertyKey, unknown>;
  // Deepest first: cutting a list first would remove what a later path names.
  const issues = first.error.issues.toSorted(
    (a, b) => b.path.length - a.path.length,
  );
  for (const issue of issues) {
    if (issue.code !== "too_big" || issue.path.join() === "findings") continue;
    const parent = issue.path
      .slice(0, -1)
      .reduce((value, part) => value[part] as Node, shortened as Node);
    const key = issue.path.at(-1)!;
    const limit = Number(issue.maximum);
    const value = parent[key];
    if (typeof value === "string")
      parent[key] = `${value.trim().slice(0, limit - 1)}…`;
    else if (Array.isArray(value)) parent[key] = value.slice(0, limit);
  }
  return schema.parse(shortened);
}

export function parseAutonomousReport(
  answer: string,
  version?: 2,
  source: "app" | "preview" | "repository" = "app",
): Report {
  const json: unknown = JSON.parse(agentReportJSON(answer));
  if (source === "preview") return parseShortened(previewReportSchema, json);
  if (source === "repository")
    return parseShortened(receivedInvestigationReportSchema, json);
  // Only a hunt has coverage. Checking its own contract names the wrong field.
  if (typeof json === "object" && json && "coverage" in json)
    return parseShortened(receivedHuntReportSchema, json);
  const hosted = z.union([evidenceReportSchema, knownBugsReportSchema]);
  if (version === 2) return hosted.parse(json);
  return z.union([hosted, autonomousReportSchema]).parse(json);
}

/** The report a run was asked for. */
export const parseRunReport = (run: Run, answer: string) =>
  parseAutonomousReport(
    answer,
    run.agentReportVersion,
    run.pullRequest ? "preview" : run.investigation ? "repository" : "app",
  );

// The problems that stopped the testing. Small gaps do not block a run. A
// report that tested nothing was blocked, whatever it answers.
export const testingBlockers = (report: Report) =>
  "coverage" in report &&
  report.blockersStoppedTesting === false &&
  report.coverage.tested.length
    ? []
    : report.blockers;

export function autonomousReportText(report: Report) {
  const blocked = testingBlockers(report).length > 0;
  const findings = report.findings.filter(worthwhileAssessment);
  return [
    ...(findings.length
      ? findings.map(
          (finding) =>
            `${finding.title}\n${finding.impact}\nSuggested fix: ${finding.suggestedFix}`,
        )
      : ["No suggested fixes found."]),
    ...report.blockers.map(
      (blocker) => `${blocked ? "Blocked" : "Could not test"}: ${blocker}`,
    ),
    ...("coverage" in report
      ? [
          ["Tested", report.coverage.tested] as const,
          ["Not tested", report.coverage.notTested] as const,
        ].flatMap(([label, areas]) =>
          areas.length ? [`${label}: ${areas.join("; ")}`] : [],
        )
      : []),
  ].join("\n\n");
}

const refusedFinding = (index: number, error: UserError) =>
  new UserError(`Finding ${index + 1}: ${error.message}`, error.status);

export async function saveAutonomousFindings(
  store: Storage,
  run: Run,
  answer: string,
  secrets: string[],
  // For a private repository: how to read its files, and where its quoted lines
  // go instead of into the finding.
  privateCode?: {
    read: (path: string) => string | undefined;
    save: (finding: BugSuggestion, excerpts: CodeExcerpt[]) => Promise<void>;
  },
): Promise<BugSuggestion[]> {
  ensure(
    answer.length <= 100000,
    "The agent report exceeds the storage limit.",
  );
  const report = parseRunReport(run, redactReport(answer, secrets));
  const readCode =
    run.investigation && codeReader(run.investigation, privateCode?.read);
  const origins = new Set([
    run.snapshot.project.origin,
    ...(run.snapshot.agent.additionalOrigins ?? []),
  ]);
  const observations = new Map<
    string,
    { runId: string; kind: string; url?: string; method: string }
  >();
  // A finding shows the latest recording and screenshot from the browser
  // identities its evidence came from, even when the agent didn't cite them.
  let runEvidence: Evidence[] | undefined;
  const withReproductionMedia = async (ids: string[], sources = ids) => {
    runEvidence ??= await store.forRun("evidence", run.id, false, {
      trace: false,
    });
    const contexts = new Set(
      runEvidence
        .filter((e) => sources.includes(e.id) && e.kind === "browser")
        .map((e) => e.contextId),
    );
    const media = runEvidence.filter(
      (e) => e.kind === "browser" && contexts.has(e.contextId),
    );
    const latest = (has: (e: Evidence) => unknown) =>
      media.filter(has).at(-1)?.id;
    const attached = [
      latest((e) => e.observation.hasRecording || e.observation.recording),
      latest((e) => e.observation.hasScreenshot || e.observation.screenshot),
    ].filter((id): id is string => Boolean(id));
    return [...new Set([...ids, ...attached])];
  };
  const observationFor = async (id: string) => {
    let observation = observations.get(id);
    if (!observation) {
      const evidence = await store.get("evidence", id);
      observation = {
        runId: evidence.runId,
        kind: evidence.kind,
        url: evidence.observation.url,
        method:
          evidence.kind === "http"
            ? String(evidence.action.method || "GET")
            : "GET",
      };
      observations.set(id, observation);
    }
    ensure(
      observation.runId === run.id && observation.kind !== "trace",
      "Finding evidence must be an observation from this run.",
    );
    return observation;
  };
  type SavedFinding = z.infer<
    typeof autonomousReportSchema
  >["findings"][number] &
    Pick<
      Finding,
      "severity" | "stepEvidenceIds" | "rootCause" | "sourceCode"
    > & {
      duplicateOf?: string | null;
    };
  // Pictures explain a bug; the cited evidence proves it. A wrong picture ID is
  // left out instead of losing the report.
  const stepPictures = async (ids: string[]) => {
    runEvidence ??= await store.forRun("evidence", run.id, false, {
      trace: false,
    });
    const pictures = new Set(
      runEvidence
        .filter((e) => e.observation.hasScreenshot || e.observation.screenshot)
        .map((e) => e.id),
    );
    return [...new Set(ids)].filter((id) => pictures.has(id));
  };
  const findings: SavedFinding[] = [];
  // Wrong evidence must not cost the other findings, so that finding is left
  // out with a reason. An agent that names an unrelated target is still refused.
  const refused: { index: number; error: UserError }[] = [];
  // Checking a quote downloads its file, so the findings' files download
  // together. The findings are still judged one by one, in order.
  const reported: (typeof report.findings)[number][] = report.findings;
  const quotedCode = new Map<
    (typeof reported)[number],
    CodeExcerpt[] | UserError
  >();
  if (readCode)
    await eachTogether(reported, async (input) => {
      if (!("code" in input) || !worthwhileAssessment(input)) return;
      try {
        quotedCode.set(input, await readCode(input.code));
      } catch (error) {
        if (!(error instanceof UserError)) throw error;
        quotedCode.set(input, error);
      }
    });
  for (const [index, input] of report.findings.entries()) {
    if (!worthwhileAssessment(input)) continue;
    if ("code" in input) {
      try {
        ensure(readCode, "This run has no repository to check the code in.");
        const { code: _code, ...fields } = input;
        const sourceCode = quotedCode.get(input)!;
        if (sourceCode instanceof UserError) throw sourceCode;
        findings.push({
          ...fields,
          sourceCode,
          // Without the commit, so the same file is one place in every run.
          surface: codeUrl(
            run.investigation!.repository,
            run.investigation!.branch,
            sourceCode[0]!.path,
          ),
          evidenceIds: [],
        });
      } catch (error) {
        if (!(error instanceof UserError)) throw error;
        refused.push({ index, error });
      }
      continue;
    }
    // Saved evidence, not the agent, names the target of such a finding.
    const primary =
      "primaryEvidenceId" in input && input.surface === null
        ? input.primaryEvidenceId
        : undefined;
    const hosted = primary !== undefined;
    try {
      let finding: SavedFinding;
      if ("primaryEvidenceId" in input) {
        const { primaryEvidenceId, ...fields } = input;
        if (fields.surface === null) {
          ensure(
            primaryEvidenceId,
            "Select primary saved browser or HTTP evidence.",
          );
          const observation = await observationFor(primaryEvidenceId);
          ensure(
            ["browser", "http"].includes(observation.kind) && observation.url,
            "Primary evidence must be a saved browser or HTTP observation with a target URL.",
          );
          ensure(
            inScope(observation.url, observation.method, run.snapshot, true),
            "Primary evidence is outside the authorized test scope.",
          );
          finding = {
            ...fields,
            surface: observation.url,
            evidenceIds: [
              ...new Set([primaryEvidenceId, ...fields.evidenceIds]),
            ],
          };
        } else {
          ensure(
            primaryEvidenceId === null,
            "MCP and command findings must use their approved surface without primary browser evidence.",
          );
          finding = { ...fields, surface: fields.surface };
        }
      } else finding = input;
      if (finding.stepEvidenceIds)
        finding.stepEvidenceIds = await stepPictures(finding.stepEvidenceIds);
      const unusable = new Set<string>();
      for (const id of hosted ? finding.evidenceIds : [])
        try {
          const observation = await observationFor(id);
          ensure(
            observation.url &&
              ["browser", "http"].includes(observation.kind) &&
              inScope(observation.url, observation.method, run.snapshot),
            "Supporting evidence is outside the authorized test scope.",
          );
        } catch (error) {
          // The primary observation proves the bug. A wrong ID beside it is
          // never attached, but it does not lose the bug.
          if (!(error instanceof UserError) || id === primary) throw error;
          unusable.add(id);
        }
      finding.evidenceIds = finding.evidenceIds.filter(
        (id) => !unusable.has(id),
      );
      for (const id of hosted ? [] : finding.evidenceIds) {
        const observation = await observationFor(id);
        ensure(
          observation.url &&
            new URL(observation.url, run.snapshot.project.origin).href ===
              new URL(finding.surface, run.snapshot.project.origin).href,
          "Finding evidence is from a different target.",
        );
      }
      if (finding.surface.startsWith("mcp:")) {
        const selected = finding.surface.slice(4);
        ensure(
          run.snapshot.agent.mcpTools.includes(selected) &&
            run.snapshot.project.mcps.some((connection) =>
              connection.tools.some(
                (tool) => `${connection.name}/${tool}` === selected,
              ),
            ),
          "The finding is outside the authorized MCP tools.",
        );
      } else if (finding.surface.startsWith("command://")) {
        const plan = run.snapshot.agent.software;
        ensure(
          plan && softwareSurfaces(plan).includes(finding.surface),
          "The finding is outside the authorized software commands.",
        );
      } else {
        let url: URL;
        try {
          url = new URL(finding.surface);
        } catch {
          ensure(false, "The finding has an invalid target URL.");
        }
        ensure(
          !url.username && !url.password && origins.has(url.origin),
          "The finding is outside the authorized target.",
        );
      }
      findings.push(finding);
    } catch (error) {
      if (!(error instanceof UserError)) throw error;
      const refusal =
        error.status === 404
          ? new UserError("Saved evidence is missing or unavailable.")
          : error;
      if (!hosted) throw refusedFinding(index, refusal);
      refused.push({ index, error: refusal });
    }
  }
  if (refused[0] && !findings.length)
    throw refusedFinding(refused[0].index, refused[0].error);
  const fingerprintOf = (finding: (typeof findings)[number]) =>
    fingerprint(finding, run.snapshot.project.id, run.snapshot.agent.role);
  const matches =
    (input: (typeof findings)[number], value = fingerprintOf(input)) =>
    (finding: import("./domain.ts").Finding) =>
      finding.fingerprint === value &&
      finding.title === input.title &&
      finding.actual === input.actual &&
      finding.steps === input.steps;
  const reportEvidence = (
    finding: (typeof findings)[number],
  ): Omit<Evidence, "id" | "createdAt" | "updatedAt"> => ({
    runId: run.id,
    phase: "explore",
    kind: "agent_report",
    contextId: run.sessionId || run.id,
    action: {
      action: run.investigation ? "Agent report" : "Agent reproduction",
      steps: finding.steps,
    },
    observation: { url: finding.surface, body: finding.evidence },
  });
  const save = async (
    uploads = new Map<object, StagedEvidence | undefined>(),
  ) => {
    const saved: BugSuggestion[] = [];
    const occurrences = await store.forRun("finding", run.id);
    for (const item of refused)
      await store.event(
        run.id,
        `Finding ${item.index + 1} was not saved: ${item.error.message} Its text is in the run result.`,
      );
    let remaining = run.snapshot.agent.maxFindings;
    for (const reported of findings) {
      const { duplicateOf, ...input } = reported;
      const repeated = await repeatedBug(store, run, duplicateOf);
      if (repeated?.notABugReason) continue;
      // The limit counts new bugs, so a known one cannot push them out.
      if (!repeated && remaining-- <= 0) continue;
      const fingerprintValue = fingerprintOf(reported);
      const same = matches(reported, fingerprintValue);
      if (occurrences.some(same)) continue;
      const prior =
        repeated ||
        (
          await store.searchFindingRoots(run.snapshot.project.id, {
            surface: input.surface,
            query: input.title,
            fingerprint: fingerprintValue,
          })
        ).find(same);
      const observedAt = new Date().toISOString();
      const history = prior
        ? await store.findingHistory(run.snapshot.project.id, [prior.id])
        : undefined;
      const current =
        history &&
        findingResolutions(history.findings, history.runs).find(
          (f) => f.id === prior!.id,
        );
      const regressionOf =
        current?.resolution === "fixed" &&
        current.fixedAt &&
        observedAt > current.fixedAt
          ? prior!.id
          : undefined;
      if (regressionOf)
        await store.update("finding", regressionOf, {
          resolution: "still_failing",
        });
      const { evidence: _evidence, ...finding } = input;
      const evidence = await store.insert(
        "evidence",
        reportEvidence(reported),
        uploads.get(reported),
      );
      const suggestion: Omit<BugSuggestion, "id" | "createdAt" | "updatedAt"> =
        {
          ...finding,
          runId: run.id,
          projectId: run.snapshot.project.id,
          ...(run.pullRequest
            ? {
                pullRequest: {
                  repository: run.pullRequest.repository,
                  number: run.pullRequest.number,
                  url: run.pullRequest.url,
                },
              }
            : {}),
          severity: input.severity,
          status: prior ? "duplicate" : "suspected",
          ...(prior
            ? {
                duplicateOf: prior.id,
                duplicateReason: repeated
                  ? "The testing agent recognized this known bug."
                  : "Same target, expectation, observed failure, and reproduction steps.",
              }
            : {}),
          ...(regressionOf ? { regressionOf } : {}),
          basis: finding.impact,
          verification: run.investigation
            ? `Found by reading the code at commit ${run.investigation.commit.slice(0, 7)}. Lux did not run it.`
            : "Reproduced by the testing agent.",
          observedAt,
          ...(privateCode && finding.sourceCode
            ? {
                sourceCode: finding.sourceCode.map(
                  ({ text: _text, ...place }) => place,
                ),
              }
            : {}),
          evidenceIds: [
            ...(await withReproductionMedia(
              input.evidenceIds || [],
              finding.evidenceIds,
            )),
            evidence.id,
          ],
          fingerprint: fingerprintValue,
        };
      const occurrence = (await store.insert(
        "finding",
        suggestion,
      )) as BugSuggestion;
      if (privateCode && finding.sourceCode)
        await privateCode.save(occurrence, finding.sourceCode);
      occurrences.push(occurrence);
      saved.push(occurrence);
    }
    return saved;
  };
  if (!store.withUploads || !findings.length)
    return store.transaction(() => save());
  // A repeated report has nothing to upload.
  const occurrences = await store.forRun("finding", run.id);
  const unsaved = findings.filter(
    (finding) => !occurrences.some(matches(finding)),
  );
  return store.withUploads(unsaved.map(reportEvidence), (uploads) =>
    store.transaction(() =>
      save(new Map(unsaved.map((finding, index) => [finding, uploads[index]]))),
    ),
  );
}
