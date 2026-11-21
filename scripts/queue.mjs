import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { appendFile, readFile, writeFile } from "node:fs/promises";
import { releaseAdmission } from "./release-allowance.mjs";
import { reconcileRelease, closeAuditedRelease } from "./queue-reconcile.mjs";
import { Queue } from "./queue-core.mjs";
import { GithubQueue, repository } from "./queue-github.mjs";

const mode = process.argv[2];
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
if (["submit", "retry", "status"].includes(mode)) {
  if (mode === "submit" || mode === "retry") {
    const number = Number(process.argv[3]);
    assert(
      Number.isSafeInteger(number) && number > 0,
      "Provide a pull request number.",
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
        { encoding: "utf8" },
      ),
    );
    assert.equal(file.version, 1);
    console.log(JSON.stringify(file, null, 2));
  }
  process.exit(0);
}
assert.equal(
  process.env.GITHUB_ACTIONS,
  "true",
  "Run queue control through its protected GitHub workflow.",
);
assert.equal(process.env.GITHUB_REPOSITORY, repository);
assert.equal(process.env.GITHUB_REF, "refs/heads/main");
const cloud = new GithubQueue();
if (mode === "init") {
  await cloud.init();
  process.exit(0);
}
const state = await cloud.load(),
  queue = new Queue(cloud, state);
const admission = releaseAdmission();
if (admission.state === "held") console.log(`::notice::${admission.reason}`);
if (mode === "controller") {
  await reconcileRelease(cloud, queue, state);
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
    .filter((p) => p.labels.some((l) => l.name === "queue:ready"))
    .slice(0, 50)) {
    const existing = state.entries.find(
      (e) => e.number === pr.number && e.head === pr.head.sha,
    );
    if (!existing && !pr.draft) {
      if (!queue.hasCapacity()) break;
      await queue.submit(pr.number);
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
    state.entries.some((e) => e.phase === "merged") &&
    !state.release &&
    process.env.QUEUE_RELEASE_ENABLED === "true" &&
    admission.state === "ready"
  )
    await cloud.dispatchRelease();
} else if (mode === "select-release") {
  const selected = await queue.selectRelease(process.env.GITHUB_RUN_ID, {
    held: admission.state === "held",
    attempt: Number(process.env.GITHUB_RUN_ATTEMPT || "1"),
    batchAll: process.env.QUEUE_COMBINE_PENDING_RELEASES === "true",
  });
  await writeFile(
    "release-selection.json",
    JSON.stringify(selected, null, 2) + "\n",
  );
  if (process.env.GITHUB_OUTPUT)
    await appendFile(
      process.env.GITHUB_OUTPUT,
      `selected=${!!selected}\nsha=${selected?.sha || ""}\nmainSha=${selected?.mainSha || ""}\nintegrationRunId=${selected?.integrationRunId || ""}\n`,
    );
} else if (mode === "finish-release") {
  const result = await reconcileRelease(cloud, queue, state, {
    finishingOwner: process.env.GITHUB_RUN_ID,
  });
  if (result === "blocked") process.exitCode = 1;
} else if (mode === "reconcile-release") {
  const result = await reconcileRelease(cloud, queue, state);
  if (result === "blocked") process.exitCode = 1;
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
    "Choose controller, init, select-release, finish-release, reconcile-release, submit, or status.",
  );
await writeFile("queue-receipt.json", JSON.stringify(state, null, 2) + "\n");
