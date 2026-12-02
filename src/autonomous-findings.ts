import { findingResolutions } from "./fix-check.ts";
import { softwareSurfaces } from "./software-plan.ts";
import { z } from "zod";
import { ensure, fingerprint, redact } from "./domain.ts";
import type { Run, Finding } from "./domain.ts";
import type { BugSuggestion } from "./bug-suggestions.ts";
export type { BugSuggestion } from "./bug-suggestions.ts";
import type { Storage } from "./storage.ts";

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

type ReportFinding = z.infer<typeof autonomousReportSchema>["findings"][number];
function worthwhileAssessment(
  finding: ReportFinding,
): finding is ReportFinding & { severity: Finding["severity"] } {
  return finding.severity !== "none";
}

export function parseAutonomousReport(answer: string) {
  const trimmed = answer.trim();
  const fenced = /^```(?:json)?\r?\n([\s\S]*)\r?\n```$/.exec(trimmed);
  return autonomousReportSchema.parse(JSON.parse(fenced?.[1] ?? trimmed));
}

export function autonomousReportText(
  report: z.infer<typeof autonomousReportSchema>,
) {
  const findings = report.findings.filter(worthwhileAssessment);
  return [
    ...(findings.length
      ? findings.map(
          (finding) =>
            `${finding.title}\n${finding.impact}\nSuggested fix: ${finding.suggestedFix}`,
        )
      : ["No suggested fixes found."]),
    ...report.blockers.map((blocker) => `Blocked: ${blocker}`),
  ].join("\n\n");
}

export async function saveAutonomousFindings(
  store: Storage,
  run: Run,
  answer: string,
  secrets: string[],
): Promise<BugSuggestion[]> {
  ensure(
    answer.length <= 100000,
    "The agent report exceeds the storage limit.",
  );
  const report = parseAutonomousReport(redact(answer, secrets));
  const origins = new Set([
    run.snapshot.project.origin,
    ...(run.snapshot.agent.additionalOrigins ?? []),
  ]);
  const observations = new Map<
    string,
    { runId: string; kind: string; url?: string }
  >();
  for (const finding of report.findings.filter(worthwhileAssessment)) {
    for (const id of finding.evidenceIds || []) {
      let observation = observations.get(id);
      if (!observation) {
        const evidence = await store.get("evidence", id);
        observation = {
          runId: evidence.runId,
          kind: evidence.kind,
          url: evidence.observation.url,
        };
        observations.set(id, observation);
      }
      ensure(
        observation.runId === run.id && observation.kind !== "trace",
        "Finding evidence must be an observation from this run.",
      );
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
      continue;
    }
    if (finding.surface.startsWith("command://")) {
      const plan = run.snapshot.agent.software;
      ensure(
        plan && softwareSurfaces(plan).includes(finding.surface),
        "The finding is outside the authorized software commands.",
      );
      continue;
    }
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
  return store.transaction(async () => {
    const saved: BugSuggestion[] = [];
    const occurrences = await store.forRun("finding", run.id);
    for (const input of report.findings
      .filter(worthwhileAssessment)
      .slice(0, run.snapshot.agent.maxFindings)) {
      const fingerprintValue = fingerprint(
        input,
        run.snapshot.project.id,
        run.snapshot.agent.role,
      );
      const matches = (finding: import("./domain.ts").Finding) =>
        finding.fingerprint === fingerprintValue &&
        finding.title === input.title &&
        finding.actual === input.actual &&
        finding.steps === input.steps;
      if (occurrences.some(matches)) continue;
      const prior = (
        await store.searchFindingRoots(run.snapshot.project.id, {
          surface: input.surface,
          query: input.title,
          fingerprint: fingerprintValue,
        })
      ).find(matches);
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
      const { evidence: body, ...finding } = input;
      const evidence = await store.insert("evidence", {
        runId: run.id,
        phase: "explore",
        kind: "agent_report",
        contextId: run.sessionId || run.id,
        action: { action: "Agent reproduction", steps: finding.steps },
        observation: { url: finding.surface, body },
      });
      const suggestion: Omit<BugSuggestion, "id" | "createdAt" | "updatedAt"> =
        {
          ...finding,
          runId: run.id,
          projectId: run.snapshot.project.id,
          severity: input.severity,
          status: prior ? "duplicate" : "suspected",
          ...(prior
            ? {
                duplicateOf: prior.id,
                duplicateReason:
                  "Same target, expectation, observed failure, and reproduction steps.",
              }
            : {}),
          ...(regressionOf ? { regressionOf } : {}),
          basis: finding.impact,
          verification: "Reproduced by the testing agent.",
          observedAt,
          evidenceIds: [...(input.evidenceIds || []), evidence.id],
          fingerprint: fingerprintValue,
        };
      const occurrence = (await store.insert(
        "finding",
        suggestion,
      )) as BugSuggestion;
      occurrences.push(occurrence);
      saved.push(occurrence);
    }
    return saved;
  });
}
