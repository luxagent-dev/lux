import { softwareSurface } from "./software-plan.ts";
import { z } from "zod";
import { ensure, fingerprint, redact } from "./domain.ts";
import type { Run } from "./domain.ts";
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
            surface: text,
            impact: text,
            expected: text,
            actual: text,
            steps: text,
            suggestedFix: text,
            evidence: text,
          })
          .strict(),
      )
      .max(50),
    blockers: z.array(text).max(10),
  })
  .strict();

export function autonomousReportText(
  report: z.infer<typeof autonomousReportSchema>,
) {
  return [
    ...(report.findings.length
      ? report.findings.map(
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
  const report = autonomousReportSchema.parse(
    JSON.parse(redact(answer, secrets)),
  );
  const origins = new Set([
    run.snapshot.project.origin,
    ...(run.snapshot.agent.additionalOrigins ?? []),
  ]);
  for (const finding of report.findings) {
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
        plan &&
          plan.commands.some(
            (command) =>
              softwareSurface(plan, command.program, command.prefix) ===
              finding.surface,
          ),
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
    for (const input of report.findings.slice(
      0,
      run.snapshot.agent.maxFindings,
    )) {
      const fingerprintValue = fingerprint(
        input,
        run.snapshot.project.id,
        run.snapshot.agent.role,
      );
      const prior = (
        await store.searchFindingRoots(run.snapshot.project.id, {
          surface: input.surface,
          query: input.title,
          fingerprint: fingerprintValue,
        })
      ).find(
        (finding) =>
          finding.runId === run.id &&
          finding.fingerprint === fingerprintValue &&
          finding.title === input.title &&
          finding.actual === input.actual &&
          finding.steps === input.steps,
      );
      if (prior) continue;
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
          severity: "medium",
          status: "suspected",
          basis: finding.impact,
          verification: "Reproduced by the testing agent.",
          observedAt: new Date().toISOString(),
          evidenceIds: [evidence.id],
          fingerprint: fingerprintValue,
        };
      saved.push((await store.insert("finding", suggestion)) as BugSuggestion);
    }
    return saved;
  });
}
