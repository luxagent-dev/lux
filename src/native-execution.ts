import {
  investigationTask,
  UNMERGED_FIXES,
  sourceTask,
  testDataRule,
} from "./agent-instructions.ts";
import { agentReportJSON, redactReport } from "./agent-report.ts";
import { verificationLimits } from "./verification-settings.ts";
import { isCatalogPlan } from "./software-plan.ts";
import { isDefaultScope } from "./scope.ts";
import { repairCheckNames, repairWorkspaceConfig } from "./repair-plan.ts";
import * as z from "zod";
import { ensure, selectedMcpConnections, UserError } from "./domain.ts";
import type { Finding, PullRequestCheck, Run, Snapshot } from "./domain.ts";
import { allSettled } from "./settled.ts";
import type { Storage } from "./storage.ts";
import { runFinished } from "./run-transitions.ts";
import { reportsFindings, runLimits } from "./run-limits.ts";

export type NativeCheck = {
  findingId: string;
  sourceRunId: string;
  expected: string;
  actual: string;
  steps: string;
  surface: string;
};
export type NativeFixPreparation = {
  snapshot: Snapshot;
  nativeCheck: NativeCheck;
  pullRequest?: PullRequestCheck;
};
export type PreviewPreparation = {
  snapshot: Snapshot;
  pullRequest: PullRequestCheck;
};
export const nativeExecution = (
  run: Pick<Run, "execution"> &
    Partial<Pick<Run, "fixCheck">> & {
      snapshot:
        | Run["snapshot"]
        | { agent: Pick<Run["snapshot"]["agent"], "mode"> };
    },
) =>
  run.execution === "openai_hosted" ||
  (run.execution !== "local_worker" &&
    run.snapshot.agent.mode === "vanilla" &&
    !("fixCheck" in run && run.fixCheck));
export const NATIVE_RUN_SQL =
  "(data->>'execution'='openai_hosted' OR (data->>'execution' IS DISTINCT FROM 'local_worker' AND data->'snapshot'->'agent'->>'mode'='vanilla' AND NOT data ? 'fixCheck'))";
const text = z.string().trim().min(1).max(12000);
// What the answers of a check on a saved bug mean. A second check of a new
// finding reads "fixed" as "did not reproduce", so it covers false alarms too.
export const checkAnswers =
  "Answer fixed when you followed the steps and the expected result held, even if the saved failure was never a bug. Answer still_failing only when you saw that the expected result did not hold.";
export const nativeCheckReportSchema = z
  .object({
    status: z.enum(["fixed", "still_failing", "inconclusive"]),
    expected: text,
    actual: text,
    steps: text,
    evidence: text,
    blockers: z.array(text).max(10),
  })
  .strict()
  .refine(
    (r) => r.status === "inconclusive" || r.blockers.length === 0,
    "An access blocker cannot establish a fix result.",
  );

const copyExpected = (expected: string) =>
  `Copy the expected field exactly from ${JSON.stringify(expected)}. Do not explore for new bugs. Stop after checking the saved failure. Return the check report schema.`;

function repositoryTask(run: Run, source: NonNullable<Run["investigation"]>) {
  const { agent, project } = run.snapshot;
  const check = run.nativeCheck;
  return [
    agent.task,
    investigationTask(source),
    check || source.private ? "" : UNMERGED_FIXES,
    `Finish within ${runLimits(run).minutes} minutes${check ? "" : `; report at most ${agent.maxFindings} findings`}. Save the final report promptly.`,
    project.notes ? `What the team says about it: ${project.notes}` : "",
    check
      ? `Another agent reported this bug after reading an earlier version of the code: ${JSON.stringify(check)}. Read the code at this commit yourself and try to disprove the report. Check the report's claims as well, above all what its expected result rests on, such as how another code path behaves. Follow each path line by line, through every early return, continue, break and exception, and quote the lines. If the expected result rests on a false claim, and neither the team's notes nor any other code, test or document promises that result, the report is wrong: answer fixed. A false claim that the expected result does not rest on is no reason to reject the report. Answer still_failing only when the steps still lead to the wrong result, and name the file and lines in evidence. Answer fixed when the code gives the expected result, even if the report was never right. Answer inconclusive when reading cannot settle it. ${copyExpected(check.expected)}`
      : "",
    "Return only the supplied final report JSON.",
  ]
    .filter(Boolean)
    .join("\n");
}

export function nativeTask(run: Run) {
  if (run.investigation && !run.repair)
    return repositoryTask(run, run.investigation);
  const { agent, project } = run.snapshot;
  const limits = runLimits(run);
  const reportTargets =
    run.nativeCheck || run.fixCheck
      ? ""
      : "Use http_request for HTTP tests so Lux saves their observations. For browser or HTTP findings, set surface to null and primaryEvidenceId to the saved observation ID that shows the failure. Lux derives the target URL from that observation. Include supporting saved observations in evidenceIds. Use mcp:connection/tool as the surface for MCP findings and command://program/approved-prefix for software findings, with primaryEvidenceId set to null.";
  const source =
    project.sourceRepository && reportsFindings(run) && !run.pullRequest
      ? sourceTask(project.sourceRepository)
      : "";
  return `${agent.task}\nProject: ${project.origin}\nApproved additional origins: ${agent.additionalOrigins?.join(", ") || "none"}.\nFinish within ${limits.minutes} minutes; report at most ${agent.maxFindings} findings. A harmless defect does not count. Save the final report promptly.\nExpected behavior: ${project.notes || "Establish it from the product and its documentation."}\nAuthorized scope (paths, methods and purpose): ${JSON.stringify(agent.rules)}. These are user instructions; do not broaden them. ${agent.strictBrowserScope ? "Apply these rules to page dependencies too." : "Public page dependencies may load."}\n${agent.requireCleanup ? "Use register_cleanup before target writes, then delete each registered resource and use verify_cleanup before reporting completion. " : ""}${testDataRule(project, agent)}\n${agent.expectations.length ? `Expected contracts: ${JSON.stringify(agent.expectations)}` : ""}\n${agent.software && !isCatalogPlan(agent.software) ? `Approved software plan: ${JSON.stringify(agent.software)}. Install only its pinned packages and follow its approved commands. Saved software credentials are supplied under their variable names.` : ""}\nLux http_request adds selected API tokens as Bearer tokens for their listed hosts; never copy token values. Use {{login:username}} and {{login:password}} references as complete Lux browser fill values for saved sign-in. When the site asks for an authenticator code, fill {{login:totp}}; Lux types the current code.\n${run.continuation ? "This continues an earlier run. Inspect current target state and saved context; do not repeat uncertain writes." : ""}\n${run.nativeCheck || run.fixCheck ? `Check the saved bug using the native agent. This is an agent check, not a deterministic replay. Independently reproduce the saved steps and compare current behavior with the expected result. ${checkAnswers} Access failures or incomplete checks are inconclusive. List in blockers only what stopped you from finishing the check; Lux rejects fixed and still_failing answers that have blockers. Put any other note in actual. Saved check: ${JSON.stringify(run.nativeCheck || run.fixCheck)}. ${copyExpected(run.nativeCheck?.expected || JSON.stringify(run.fixCheck?.assertion))}` : ""}\n${
    run.repair
      ? `Fix only the saved bug in this public repository: ${JSON.stringify(run.repair)}. Clone https://github.com/${run.repair.repository}.git and check out ${run.repair.startSha}${run.repair.baseBranch ? ` (base branch ${run.repair.baseBranch})` : ""}. Write scripts/lux-regression.mts first, prove it fails with an assertion before source edits, freeze it, then prove it passes after the fix. ${(() => {
          const w = repairWorkspaceConfig(run.repair.workspace);
          return `Install dependencies from the committed lockfile without lifecycle scripts.${w.buildScript ? ` Build with npm run ${w.buildScript}.` : ""} Start the app with npm run ${w.startScript} on the PORT environment variable. Change only files under ${w.sourcePaths.join(", ")}, plus scripts/lux-regression.mts. After the fix, run ${w.checkScripts.map((c) => `npm run ${c}`).join(", ")}; each must pass.`;
        })()} Capture real before/after images or videos. Save /workspace/outputs/repair.json so it matches /workspace/repair-payload-schema.json exactly, and check it against that schema before you finish. Name the checks ${repairCheckNames(run.repair.workspace).join(", ")}, and use the media paths from the schema. Encode every file, including source code, as base64 without line breaks. Decode each one again and compare it with the original before you finish. Keep repair.json under 3 MB. Do not publish to GitHub yourself. Lux validates the artifact and publishes the draft PR. If checks fail, report a blocker and do not produce a publication artifact.`
      : ""
  }\n${source}\n${reportTargets} Save useful screenshots and reproduction files under /workspace/outputs. For a browser bug, record the reproduction: call the browser start_recording action, repeat the steps until the failure is visible, then call save_recording and cite the returned recording and screenshot evidence ids with that finding. Keep the clip under 3 MB. Do not rerun a costly test just to record it. Never place credentials in outputs. Return only the supplied final report JSON.`;
}

export async function prepareNativeFix(
  store: Storage,
  findingId: string,
  // The finding and its run, when the caller has just read them.
  saved?: { occurrence: Finding; source: Run },
): Promise<NativeFixPreparation> {
  const occurrence =
    saved?.occurrence ?? (await store.get("finding", findingId));
  const finding = occurrence.duplicateOf
    ? await store.get("finding", occurrence.duplicateOf)
    : occurrence;
  ensure(
    occurrence.projectId === finding.projectId &&
      ["suspected", "confirmed"].includes(finding.status) &&
      !finding.duplicateOf,
    "Only an actionable, distinct finding can be checked.",
    409,
  );
  const source = saved?.source ?? (await store.get("run", occurrence.runId));
  ensure(
    runFinished(source) && source.state !== "failed" && !source.uncertainWrite,
    "Finish the original run and cleanup first.",
    409,
  );
  const cleanedUp = async () =>
    ensure(
      (await store.forRun("resource", source.id)).every(
        (r) => r.state === "complete",
      ),
      "Original cleanup is incomplete.",
      409,
    );
  // A preview bug is checked where it was found, with the same limited access.
  const currentProject = async () =>
    source.pullRequest
      ? source.snapshot.project
      : store.get("project", finding.projectId);
  // Unfinished cleanup is reported before a missing project.
  const [, project] = await allSettled([cleanedUp(), currentProject()]);
  return {
    ...(source.pullRequest ? { pullRequest: source.pullRequest } : {}),
    snapshot: {
      project,
      agent: {
        ...source.snapshot.agent,
        ...verificationLimits(source.snapshot.agent, project),
        mode: "vanilla",
        intervalMinutes: 0,
        cronExpression: undefined,
        regression: undefined,
        nativeRegression: undefined,
        task: `Check this bug: ${finding.title}`,
      },
    },
    nativeCheck: {
      findingId: finding.id,
      sourceRunId: source.id,
      expected: finding.expected,
      actual: finding.actual,
      steps: finding.steps,
      surface: finding.surface,
    },
  };
}

export async function saveNativeCheck(
  store: Storage,
  run: Run,
  answer: string,
  secrets: string[],
) {
  const report = nativeCheckReportSchema.parse(
    JSON.parse(agentReportJSON(redactReport(answer, secrets))),
  );
  ensure(run.nativeCheck || run.fixCheck, "This run has no saved check.");
  ensure(
    report.expected ===
      (run.nativeCheck?.expected || JSON.stringify(run.fixCheck!.assertion)),
    "The report changed the saved expectation.",
    400,
  );
  if (report.status === "inconclusive") return report;
  await store.transaction(async () => {
    if ((await store.get("run", run.id)).fixResult) return;
    const evidence = await store.insert("evidence", {
      runId: run.id,
      phase: "verify",
      kind: "agent_report",
      contextId: run.sessionId || run.id,
      action: { action: "Agent fix check", steps: report.steps },
      observation: {
        url: run.nativeCheck?.surface || run.fixCheck!.target.url,
        body: report.evidence,
        expected: report.expected,
        actual: report.actual,
      },
    });
    await store.update("run", run.id, {
      fixResult: {
        status: report.status as "fixed" | "still_failing",
        evidenceId: evidence.id,
        observedAt: new Date().toISOString(),
      },
    });
  });
  return report;
}

// Hosted shells can access the target outside the browser adapter. Do not claim
// browser-only checks enforce a method/path policy across that environment.
export class UnsupportedExecutionPolicy extends UserError {}
type PolicyFields = Pick<
  Snapshot["agent"],
  "rules" | "requireCleanup" | "strictBrowserScope" | "software"
>;
export function nativePolicyError(agent: PolicyFields) {
  const unsupported = [
    !isDefaultScope(agent.rules) && "custom path rules",
    agent.requireCleanup && "required cleanup",
    agent.strictBrowserScope && "strict browser scope",
    agent.software &&
      !isCatalogPlan(agent.software) &&
      "a custom software plan",
  ].filter((item): item is string => Boolean(item));
  if (!unsupported.length) return;
  const list =
    unsupported.length === 1
      ? unsupported[0]
      : `${unsupported.slice(0, -1).join(", ")} or ${unsupported.at(-1)}`;
  return `The hosted sandbox can't enforce ${list}. Remove ${unsupported.length === 1 ? "it" : "them"}, or run this agent with the local Lux CLI or a local worker.`;
}

// Hosted Lux starts every agent run that is not on a local worker in the
// hosted sandbox (see enqueue), whatever the agent's legacy mode says. A saved
// procedure regression replays as a fix check instead.
export function hostedPolicyError(
  agent: PolicyFields & Pick<Snapshot["agent"], "execution" | "regression">,
) {
  return agent.execution === "local_worker" || agent.regression
    ? undefined
    : nativePolicyError(agent);
}
// The hosted sandbox tells connections apart by name. A run whose agent uses two
// with the same name still starts, but may reach only one of them.
export function connectionNameWarning(
  connections: readonly { name: string; tools: readonly string[] }[],
  mcpTools: readonly string[],
) {
  const names = selectedMcpConnections(connections, mcpTools).map(
    ({ name }) => name,
  );
  const repeated = names.find((name, index) => names.indexOf(name) !== index);
  return repeated
    ? `This agent uses two tool connections named "${repeated}". It may reach only one of them. Rename one in the project's settings.`
    : undefined;
}
export function requireHostedPolicy(
  agent: Parameters<typeof hostedPolicyError>[0],
  status = 400,
) {
  const error = hostedPolicyError(agent);
  if (error) throw new UnsupportedExecutionPolicy(error, status);
}
