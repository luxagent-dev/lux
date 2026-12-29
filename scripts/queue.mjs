import { ReleaseStoreError, releaseStoreRoot } from "./ci-store.mjs";
import { controlsQueue } from "./queue-events.mjs";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { appendFile, readFile, writeFile } from "node:fs/promises";
import {
  releaseAdmission,
  batchReleaseAdmission,
} from "./release-allowance.mjs";
import { reconcileRelease, closeAuditedRelease } from "./queue-reconcile.mjs";
import {
  batchSource,
  listedBatchSource,
  scheduleBatch,
} from "./batch-release.mjs";
import { PullAdmissionError, Queue } from "./queue-core.mjs";
import { GithubQueue, repository } from "./queue-github.mjs";
import { readBranchSweep, sweepBranches } from "./queue-branches.mjs";

const mode = process.argv[2];
if (mode === "release-now") {
  execFileSync(
    "gh",
    [
      "workflow",
      "run",
      "scheduled-release.yml",
      "-R",
      repository,
      "--ref",
      "main",
      ...(process.argv.includes("--retry") ? ["-f", "retry=true"] : []),
      ...(process.argv.includes("--validate-while-held")
        ? ["-f", "validate_while_held=true"]
        : []),
    ],
    { stdio: "inherit" },
  );
  process.exit(0);
}
if (["abandon", "reconcile", "audit"].includes(mode)) {
  execFileSync(
    "gh",
    [
      "workflow",
      "run",
      mode === "audit" ? "queue-recovery.yml" : "queue.yml",
      "-R",
      repository,
      "--ref",
      "main",
      ...(mode === "audit"
        ? []
        : [
            "-f",
            `operation=${mode === "abandon" ? "abandon-release" : "reconcile-release"}`,
          ]),
    ],
    { stdio: "inherit" },
  );
  process.exit(0);
}
if (
  ["submit", "retry", "status", "release-status", "diagnose"].includes(mode)
) {
  if (mode === "submit" || mode === "retry") {
    const number = Number(process.argv[3]);
    assert(
      Number.isSafeInteger(number) && number > 0,
      "Provide a pull request number.",
    );
    const pull = JSON.parse(
      execFileSync(
        "gh",
        [
          "pr",
          "view",
          String(number),
          "-R",
          repository,
          "--json",
          "baseRefName,headRefName,headRefOid,isDraft",
        ],
        { encoding: "utf8" },
      ),
    );
    if (pull.baseRefName === "dev") {
      assert(mode === "submit", "Push a fix to dev after a failed fast check.");
      assert(
        !pull.isDraft,
        "Mark the pull request ready before submitting it.",
      );
      execFileSync(
        "gh",
        [
          "pr",
          "merge",
          String(number),
          "-R",
          repository,
          "--auto",
          "--merge",
          "--match-head-commit",
          pull.headRefOid,
        ],
        { stdio: "inherit" },
      );
      process.exit(0);
    }
    const batchEnabled =
      process.env.LUX_BATCH_RELEASE_ENABLED ||
      JSON.parse(
        execFileSync(
          "gh",
          ["variable", "list", "-R", repository, "--json", "name,value"],
          { encoding: "utf8" },
        ),
      ).find((variable) => variable.name === "LUX_BATCH_RELEASE_ENABLED")
        ?.value;
    if (batchEnabled === "true")
      assert(
        batchSource({ head: pull.headRefOid, headRef: pull.headRefName }),
        "Open development pull requests against dev.",
      );
    if (mode === "retry") {
      const pr = JSON.parse(
        execFileSync(
          "gh",
          ["pr", "view", String(number), "-R", repository, "--json", "labels"],
          { encoding: "utf8" },
        ),
      );
      if (pr.labels.some((label) => label.name === "queue:retry"))
        execFileSync(
          "gh",
          [
            "pr",
            "edit",
            String(number),
            "-R",
            repository,
            "--remove-label",
            "queue:retry",
          ],
          { stdio: "inherit" },
        );
    }
    execFileSync(
      "gh",
      [
        "pr",
        "edit",
        String(number),
        "-R",
        repository,
        "--add-label",
        mode === "retry" ? "queue:retry" : "queue:ready",
      ],
      { stdio: "inherit" },
    );
    console.log(
      "Submitted. Use bun run queue:status to read merge and production results.",
    );
  } else {
    const file = JSON.parse(
      execFileSync(
        "gh",
        [
          "api",
          `repos/${repository}/contents/state.json?ref=lux-queue-state`,
          "-H",
          "Accept: application/vnd.github.raw+json",
        ],
        { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 },
      ),
    );
    assert.equal(file.version, 1);
    if (mode === "diagnose") {
      const entry = file.entries.filter((entry) => entry.devSha).at(-1);
      const partitions = (entry?.integrationFailure?.partitions || []).map(
        (partition) => {
          const diagnostic = partition.diagnostic;
          const files = [
            ...new Set(
              (diagnostic?.failedTests || []).map((failure) => failure.file),
            ),
          ].filter(
            (file) =>
              typeof file === "string" &&
              /^test\/[\w-]+(?:\.test)?\.ts$/.test(file),
          );
          const focused =
            files.length &&
            ["unit", "browser", "hosted"].includes(partition.suite) &&
            Number.isInteger(diagnostic.seed) &&
            Number.isInteger(diagnostic.concurrency)
              ? {
                  command: "node",
                  args: [
                    "scripts/test-suite.mjs",
                    partition.suite,
                    `--concurrency=${diagnostic.concurrency}`,
                    ...files,
                  ],
                  environment: { LUX_TEST_SEED: String(diagnostic.seed) },
                  prerequisites:
                    "Check out the candidate and use the disposable services and build from this CI lane. A concurrency failure may require all diagnostic.files together.",
                }
              : undefined;
          return { ...partition, focused };
        },
      );
      console.log(
        JSON.stringify(
          {
            number: entry?.number || null,
            candidate: entry?.candidate?.sha || null,
            runUrl: entry?.integrationRunId
              ? `https://github.com/${repository}/actions/runs/${entry.integrationRunId}`
              : null,
            error: entry?.error || null,
            partitions,
            retry: partitions.some(
              (partition) => partition.kind === "test-failure",
            )
              ? "Push a fix before starting another full integration run."
              : "Inspect the failing run before requesting the single infrastructure retry. Missing diagnostics do not prove a transient failure.",
          },
          null,
          2,
        ),
      );
    } else if (mode === "release-status") {
      const settings = Object.fromEntries(
        JSON.parse(
          execFileSync(
            "gh",
            ["variable", "list", "-R", repository, "--json", "name,value"],
            { encoding: "utf8" },
          ),
        ).map((variable) => [variable.name, variable.value]),
      );
      console.log(
        JSON.stringify(
          {
            enabled: settings.LUX_BATCH_RELEASE_ENABLED === "true",
            admission: batchReleaseAdmission(file, settings),
            latestBatch:
              file.entries.filter((entry) => entry.devSha).at(-1) || null,
            release: file.release,
            deployed: file.deployed || null,
          },
          null,
          2,
        ),
      );
    } else console.log(JSON.stringify(file, null, 2));
  }
  process.exit(0);
}
if (mode === "branches") {
  // The read token rejects every request that would change GitHub.
  const cloud = new GithubQueue({
    readToken: execFileSync("gh", ["auth", "token"], {
      encoding: "utf8",
    }).trim(),
  });
  console.log(
    JSON.stringify(await readBranchSweep(cloud, await cloud.load()), null, 2),
  );
  process.exit(0);
}
assert.equal(
  process.env.GITHUB_ACTIONS,
  "true",
  "Run queue control through its protected GitHub workflow.",
);
assert.equal(process.env.GITHUB_REPOSITORY, repository);
assert.equal(process.env.GITHUB_REF, "refs/heads/main");
if (
  mode === "controller" &&
  !controlsQueue(
    process.env.GITHUB_EVENT_NAME,
    JSON.parse(await readFile(process.env.GITHUB_EVENT_PATH, "utf8")),
  )
) {
  console.log("This event does not change queue state.");
  process.exit(0);
}
const cloud = new GithubQueue();
if (mode === "init") {
  await cloud.init();
  process.exit(0);
}
const state = await cloud.load(),
  queue = new Queue(cloud, state, {
    batchOnly: process.env.LUX_BATCH_RELEASE_ENABLED === "true",
    acceptanceAllowanceCents:
      process.env.QUEUE_ACCEPTANCE_ALLOWANCE_CENTS || "",
    liveAcceptance: process.env.QUEUE_LIVE_ACCEPTANCE_ENABLED !== "false",
  });
const admission = queue.batchOnly
  ? batchReleaseAdmission(state)
  : releaseAdmission();
if (admission.state === "held") console.log(`::notice::${admission.reason}`);
let reconciled;
if (["controller", "schedule"].includes(mode)) {
  async function submit(number, options = {}) {
    try {
      await queue.submit(number, options);
    } catch (error) {
      // A pull can change between the list and detail requests.
      if (!queue.batchOnly || !(error instanceof PullAdmissionError))
        throw error;
      console.log(
        `::notice::Skipping pull request #${number}: ${error.message}`,
      );
    }
  }
  reconciled = await reconcileRelease(cloud, queue, state);
  if (mode === "schedule") {
    assert.equal(
      process.env.LUX_BATCH_RELEASE_ENABLED,
      "true",
      "Scheduled releases are not enabled.",
    );
    // A previous completion may not have been processed yet. Reconcile its
    // durable state before deciding whether this request must wait.
    if (
      state.entries.some(
        (entry) =>
          ["testing", "merging"].includes(entry.phase) &&
          (!queue.batchOnly || entry.devSha),
      )
    )
      await queue.advance({
        held: process.env.QUEUE_PRODUCTION_HOLD === "true",
      });
    const scheduled = process.env.GITHUB_EVENT_NAME === "schedule";
    const validateWhileHeld = process.env.BATCH_VALIDATE_WHILE_HELD === "true";
    const selected =
      admission.state === "held" && !scheduled && !validateWhileHeld
        ? { state: "held", reason: admission.reason }
        : await scheduleBatch(cloud, state, {
            retry: process.env.BATCH_RETRY === "true",
            allowPendingRelease:
              scheduled || (admission.state === "held" && validateWhileHeld),
          });
    await writeFile(
      "batch-selection.json",
      JSON.stringify(selected, null, 2) + "\n",
    );
    console.log(JSON.stringify(selected));
    if (selected.state === "failed") process.exitCode = 1;
    if (selected.state === "retry") await queue.retry(selected.number);
    else if (
      selected.number &&
      ["submitted", "waiting"].includes(selected.state)
    )
      await submit(selected.number, {
        requestedAt: process.env.RELEASE_REQUESTED_AT,
      });
  }
  const event = JSON.parse(
    await readFile(process.env.GITHUB_EVENT_PATH, "utf8"),
  );
  if (
    event.pull_request &&
    event.action === "labeled" &&
    event.label?.name === "queue:retry"
  )
    await queue.retry(event.number);
  const pulls = await cloud.api("/pulls?state=open&per_page=100");
  for (const pr of pulls
    .filter(
      (p) =>
        p.labels.some((l) => l.name === "queue:ready") &&
        (!queue.batchOnly || listedBatchSource(p)),
    )
    .slice(0, 50)) {
    const existing = state.entries.find(
      (e) => e.number === pr.number && e.head === pr.head.sha,
    );
    if (!existing && !pr.draft) {
      if (!queue.hasCapacity()) break;
      await submit(pr.number);
    }
  }
  for (let attempt = 0; attempt < 3; attempt++) {
    const before = JSON.stringify(state.entries.map((e) => [e.head, e.phase]));
    await queue.advance({ held: process.env.QUEUE_PRODUCTION_HOLD === "true" });
    if (
      before === JSON.stringify(state.entries.map((e) => [e.head, e.phase])) ||
      state.entries.some((e) => e.phase === "testing")
    )
      break;
  }
  if (
    state.entries.some(
      (e) => e.phase === "merged" && (!queue.batchOnly || e.devSha),
    ) &&
    !state.release &&
    process.env.QUEUE_RELEASE_ENABLED === "true" &&
    admission.state === "ready"
  ) {
    // A failed selection triggers another controller run. Wait for repair
    // instead of dispatching a release on every completion.
    const store = await releaseStoreRoot().catch((error) => {
      if (!(error instanceof ReleaseStoreError)) throw error;
      console.warn(`::warning::${error.message}`);
      return null;
    });
    if (store) await cloud.dispatchRelease();
  }
} else if (mode === "retry-preparation") {
  assert.equal(
    process.env.GITHUB_EVENT_NAME,
    "workflow_dispatch",
    "Retry preparation through its manual workflow.",
  );
  assert.equal(
    process.env.QUEUE_PRODUCTION_HOLD,
    "true",
    "Keep production held while retrying preparation.",
  );
  await queue.retryPreparation(process.env.QUEUE_RETRY_RELEASE_OWNER);
} else if (mode === "select-release") {
  if (admission.state === "ready") await releaseStoreRoot();
  const selected = await queue.selectRelease(process.env.GITHUB_RUN_ID, {
    held: admission.state === "held",
    attempt: Number(process.env.GITHUB_RUN_ATTEMPT || "1"),
    batchAll:
      queue.batchOnly || process.env.QUEUE_COMBINE_PENDING_RELEASES === "true",
  });
  await writeFile(
    "release-selection.json",
    JSON.stringify(selected, null, 2) + "\n",
  );
  if (process.env.GITHUB_OUTPUT)
    await appendFile(
      process.env.GITHUB_OUTPUT,
      `selected=${!!selected}\nsha=${selected?.sha || ""}\nmainSha=${selected?.mainSha || ""}\nintegrationRunId=${selected?.integrationRunId || ""}\nliveAcceptance=${selected?.liveAcceptance !== false}\n`,
    );
} else if (mode === "finish-release") {
  reconciled = await reconcileRelease(cloud, queue, state, {
    finishingOwner: process.env.GITHUB_RUN_ID,
  });
  if (reconciled === "blocked") process.exitCode = 1;
} else if (mode === "reconcile-release") {
  reconciled = await reconcileRelease(cloud, queue, state);
  if (reconciled === "blocked") process.exitCode = 1;
} else if (mode === "close-audited-release") {
  assert.equal(process.env.GITHUB_WORKFLOW, "Recover production release");
  assert.equal(process.env.GITHUB_EVENT_NAME, "workflow_dispatch");
  assert.equal(
    process.env.QUEUE_PRODUCTION_HOLD,
    "true",
    "Keep production held during recovery.",
  );
  const audit = JSON.parse(
    await readFile("release-cleanup-audit.json", "utf8"),
  );
  await closeAuditedRelease(
    cloud,
    queue,
    state,
    audit,
    process.env.GITHUB_RUN_ID,
  );
} else if (mode === "abandon-release") {
  await queue.abandonRelease();
  await cloud.api("/actions/workflows/queue.yml/dispatches", "POST", {
    ref: "main",
  });
} else
  throw Error(
    "Choose controller, schedule, release-now, release-status, init, select-release, finish-release, reconcile-release, submit, branches, or status.",
  );
await writeFile("queue-receipt.json", JSON.stringify(state, null, 2) + "\n");
if (reconciled === "verified")
  await sweepBranches(cloud, state, {
    enabled: process.env.QUEUE_BRANCH_SWEEP_ENABLED === "true",
  });
