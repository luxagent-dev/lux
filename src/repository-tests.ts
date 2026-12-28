import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import * as z from "zod";
import { ensure, redact, UserError } from "./domain.ts";
import type { BugTest, FixTest, Project, Run } from "./domain.ts";
import { PROVIDERS, modelProvider } from "./models.ts";
import type { ProviderId } from "./models.ts";
import type { AgentsAPI } from "./provider.ts";
import { projectRepository } from "./repository-address.ts";
import {
  failedForReason,
  failureMarker,
  safeOutput,
  TEST_RUNNERS,
  testPathProblem,
} from "./repository-test-rules.ts";
import type { Storage } from "./storage.ts";

// A project can let Lux run its repository's own tests. That code runs only in
// a hosted sandbox, through src/repository-test-runner.ts, with no secrets.
//
// | Result                | Saved on the finding as | Who writes it          |
// | a test shows the bug  | reproduction            | the check of a finding |
// | that test, on new code| fixTest, source "code"  | a later check          |
// | that test, with a fix | fixTest, source "draft" | a draft fix            |

export const repositoryTestsSchema = z
  .object({ enabled: z.boolean() })
  .strict();
export type RepositoryTests = z.infer<typeof repositoryTestsSchema>;

const savedTest = z
  .object({
    path: z.string().refine((path) => !testPathProblem(path)),
    directory: z.string().max(240),
    runner: z.enum(TEST_RUNNERS),
    content: z.string().min(1).max(40_000),
  })
  .strict();
export type SavedTest = z.infer<typeof savedTest>;
/** What a run may test. `saved` is a test that already reproduced the bug. */
export type RepositoryTestPlan = { marker: string; saved?: SavedTest };

/**
 * Providers whose sandbox was shown to keep a repository's code apart. An
 * operator lists one after trying it; the list starts empty.
 */
function provenProviders() {
  const known = Object.keys(PROVIDERS) as ProviderId[];
  const listed = (process.env.LUX_REPOSITORY_TEST_PROVIDERS ?? "")
    .split(",")
    .map((name) => name.trim());
  return known.filter((name) => listed.includes(name));
}
export const sandboxRunsTests = (model?: string) =>
  provenProviders().includes(modelProvider(model));

export const testsRepository = (
  project: Pick<Project, "origin" | "repositoryTests">,
  model?: string,
) =>
  !!projectRepository(project) &&
  !!project.repositoryTests?.enabled &&
  sandboxRunsTests(model);

export async function repositoryTestsStatus(store: Storage, projectId: string) {
  const project = await store.get("project", projectId);
  const models = (await store.list("agent"))
    .filter((agent) => agent.projectId === projectId && !agent.archivedAt)
    .map((agent) => agent.model);
  const names = [
    ...new Set((models.length ? models : [undefined]).map(modelProvider)),
  ].map((id) => PROVIDERS[id]);
  const reason = !projectRepository(project)
    ? "Only a project for a repository has its own tests to run."
    : (models.length ? models : [undefined]).some(sandboxRunsTests)
      ? undefined
      : `Not available with ${names.join(" or ")} models yet.`;
  return {
    settings: { enabled: !!project.repositoryTests?.enabled },
    available: !reason,
    ...(reason ? { reason } : {}),
  };
}
export type RepositoryTestsStatus = Awaited<
  ReturnType<typeof repositoryTestsStatus>
>;

export async function saveRepositoryTests(
  store: Storage,
  projectId: string,
  raw: unknown,
) {
  const settings = repositoryTestsSchema.parse(raw);
  const status = await repositoryTestsStatus(store, projectId);
  // Turning it off always works.
  if (settings.enabled) ensure(status.available, status.reason!, 409);
  await store.update("project", projectId, { repositoryTests: settings });
  return repositoryTestsStatus(store, projectId);
}

export const savedTestOf = (
  reproduction: BugTest | undefined,
): SavedTest | undefined =>
  reproduction?.status === "reproduced" ? reproduction.test : undefined;

export const testPlan = (finding: {
  title: string;
  reproduction?: BugTest;
}): RepositoryTestPlan => {
  const saved = savedTestOf(finding.reproduction);
  return {
    // A saved test holds the message made from the title it had then.
    marker:
      (saved && /Lux finding: [A-Za-z0-9 ,.-]+/.exec(saved.content)?.[0]) ??
      failureMarker(finding.title),
    ...(saved ? { saved } : {}),
  };
};

export const runTestPlan = (
  run: Pick<Run, "nativeCheck" | "repair">,
): RepositoryTestPlan | undefined =>
  run.repair?.repositoryTest ?? run.nativeCheck?.repositoryTest;

/** The files Lux puts in the sandbox: its runner, and what the run may test. */
export function repositoryTestFiles(run: Run) {
  const plan = runTestPlan(run);
  if (!plan) return [];
  const workspace = run.repair?.workspace;
  const source = run.repair
    ? {
        repository: run.repair.repository,
        commit: run.repair.baseSha,
        fix: {
          sourcePaths: workspace!.sourcePaths,
          checkScripts: workspace!.checkScripts,
          // A later version of a fix continues from the earlier one.
          ...(run.repair.startSha !== run.repair.baseSha
            ? { from: run.repair.startSha }
            : {}),
        },
      }
    : {
        repository: run.investigation!.repository,
        commit: run.investigation!.commit,
      };
  const config = {
    runId: run.id,
    marker: plan.marker,
    ...source,
    ...(plan.saved ? { test: plan.saved } : {}),
  };
  const inline = (path: string, data: Buffer) => ({
    type: "inline" as const,
    path: `/workspace/lux-tests/${path}`,
    data: data.toString("base64"),
  });
  return [
    inline("run.cjs", readFileSync(resolve("dist/repository-test-runner.cjs"))),
    inline("config.json", Buffer.from(JSON.stringify(config))),
  ];
}

const text = z
  .string()
  .max(20_000)
  .transform((value) => safeOutput(value));
const reason = z
  .string()
  .max(5000)
  .transform((value) => safeOutput(value, 2000));
const resultSchema = z.object({
  version: z.literal(1),
  runId: z.string(),
  commit: z.string(),
  status: z.enum(["reproduced", "not_reproduced", "not_run"]),
  passes: z.boolean().optional(),
  reason: reason.optional(),
  test: savedTest.optional(),
  output: text.optional(),
  fix: z
    .object({
      status: z.enum(["passes", "fails", "not_run"]),
      reason: reason.optional(),
      output: text.optional(),
    })
    .optional(),
});
export type TestResult = Omit<
  z.infer<typeof resultSchema>,
  "version" | "runId"
>;
const RESULT_FILE = "/workspace/outputs/repository-test.json";

/** The runner's answer, checked against what this run was allowed to test. */
export function readTestResult(
  run: Run,
  raw: string,
  secrets: string[],
): TestResult {
  const plan = runTestPlan(run)!;
  const commit = run.repair?.baseSha ?? run.investigation!.commit;
  const { version: _version, ...parsed } = resultSchema.parse(JSON.parse(raw));
  const { runId, ...result } = parsed;
  ensure(
    runId === run.id && result.commit === commit,
    "The test result belongs to another run.",
    409,
  );
  if (result.status !== "not_run")
    ensure(
      result.test && result.output !== undefined,
      "The test is missing.",
      409,
    );
  if (result.test && plan.saved)
    ensure(
      JSON.stringify(savedTest.parse(result.test)) ===
        JSON.stringify(savedTest.parse(plan.saved)),
      "The saved test changed.",
      409,
    );
  if (result.status === "reproduced")
    ensure(
      result.test!.content.includes(plan.marker) &&
        // Long output loses its middle, which can hold the message.
        (result.output!.includes("\n…\n") ||
          failedForReason(result.output!, plan.marker)),
      "The test failed for a reason other than this bug.",
      409,
    );
  const safe = redact(result, secrets);
  // Text that had to be hidden would leave a test that does something else.
  ensure(
    safe.test?.content === result.test?.content,
    "The test contains a credential.",
    409,
  );
  return safe;
}

/** Saves what a run's test showed, on the run and on its finding. */
export async function recordTestResult(
  store: Storage,
  run: Run,
  result: TestResult,
) {
  const plan = runTestPlan(run);
  if (!plan) return;
  await store.transaction(async () => {
    if ((await store.get("run", run.id)).testResult) return;
    await store.update("run", run.id, { testResult: result });
    const finding = await store.get(
      "finding",
      run.repair?.findingId ?? run.nativeCheck!.findingId,
    );
    const facts = {
      commit: result.commit,
      runId: run.id,
      checkedAt: new Date().toISOString(),
    };
    if (!plan.saved) {
      if (savedTestOf(finding.reproduction)) return;
      const { status, test, output } = result;
      const reproduction: BugTest = {
        status,
        ...(result.reason ? { reason: result.reason } : {}),
        ...(test ? { test } : {}),
        ...(output ? { output } : {}),
        ...facts,
      };
      await store.update("finding", finding.id, {
        reproduction,
        // The report was saved before anything ran.
        ...(status !== "not_run" && finding.verification
          ? {
              verification: finding.verification.replace(
                " Lux did not run it.",
                "",
              ),
            }
          : {}),
      });
      return;
    }
    const shown: Pick<FixTest, "status" | "reason" | "output"> = run.repair
      ? result.status === "reproduced"
        ? (result.fix ?? {
            status: "not_run",
            reason: "The agent did not finish a fix.",
          })
        : {
            status: "not_run",
            reason: result.passes
              ? "The test already passes on the newest code, so there is nothing to fix."
              : result.reason,
            output: result.output,
          }
      : result.status === "reproduced"
        ? { status: "fails", output: result.output }
        : result.passes
          ? { status: "passes", output: result.output }
          : { status: "not_run", reason: result.reason, output: result.output };
    const fixTest: FixTest = {
      ...shown,
      source: run.repair ? "draft" : "code",
      ...facts,
    };
    await store.update("finding", finding.id, { fixTest });
  });
}

const notRun = (run: Run, why: string): TestResult => ({
  commit: run.repair?.baseSha ?? run.investigation?.commit ?? "",
  status: "not_run",
  reason: why,
});

/** Reads the runner's answer from a finished sandbox and saves it once. */
export async function saveTestResult(
  store: Storage,
  run: Run,
  api: Pick<AgentsAPI, "artifactFile" | "listArtifacts">,
  turnId: string,
  secrets: string[],
) {
  if (!runTestPlan(run) || run.testResult) return run.testResult;
  let result: TestResult;
  const { data } = await api.listArtifacts(run.sessionId!);
  if (!data.some((item) => item.path === RESULT_FILE))
    result = notRun(run, "The agent did not run a test.");
  else
    try {
      const file = await api.artifactFile(
        run.sessionId!,
        turnId,
        RESULT_FILE,
        200_000,
      );
      result = readTestResult(run, file.toString("utf8"), secrets);
    } catch (error) {
      if (
        !(
          error instanceof z.ZodError ||
          error instanceof SyntaxError ||
          (error instanceof UserError && error.status < 500)
        )
      )
        throw error;
      result = notRun(
        run,
        error instanceof UserError
          ? error.message
          : "Lux couldn't read the test result.",
      );
    }
  await recordTestResult(store, run, result);
  return result;
}

/** A run that ended before its answer was read still explains itself. */
export const recordMissingTest = (store: Storage, run: Run) =>
  recordTestResult(
    store,
    run,
    notRun(
      run,
      /limit/i.test(run.stopReason ?? "")
        ? "The run reached its limit before a test could show anything."
        : "The run ended before a test could show anything.",
    ),
  );

/** Refuses an answer that says the opposite of what the test showed. */
export function ensureAnswerMatchesTest(
  status: "fixed" | "still_failing" | "inconclusive",
  result: TestResult | undefined,
) {
  if (!result || status === "inconclusive") return;
  ensure(
    !(status === "fixed" && result.status === "reproduced") &&
      !(status === "still_failing" && result.passes),
    "The agent's answer doesn't match its test.",
    409,
  );
}
