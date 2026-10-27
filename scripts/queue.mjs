import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { appendFile, readFile, writeFile } from "node:fs/promises";
import { Queue } from "./queue-core.mjs";
import { GithubQueue, repository } from "./queue-github.mjs";

const mode = process.argv[2];
if (["submit", "status"].includes(mode)) {
  if (mode === "submit") {
    const number = Number(process.argv[3]);
    assert(
      Number.isSafeInteger(number) && number > 0,
      "Provide a pull request number.",
    );
    execFileSync(
      "gh",
      [
        "pr",
        "edit",
        String(number),
        "-R",
        repository,
        "--add-label",
        "queue:ready",
      ],
      { stdio: "inherit" },
    );
    console.log(
      "Submitted. Use npm run queue:status to read merge and production results.",
    );
  } else {
    const file = JSON.parse(
      execFileSync(
        "gh",
        ["api", `repos/${repository}/contents/state.json?ref=lux-queue-state`],
        { encoding: "utf8" },
      ),
    );
    console.log(Buffer.from(file.content, "base64").toString());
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
if (mode === "controller") {
  const event = JSON.parse(
    await readFile(process.env.GITHUB_EVENT_PATH, "utf8"),
  );
  if (
    event.pull_request &&
    event.action === "labeled" &&
    event.label?.name === "queue:ready"
  )
    await queue.submit(event.number);
  const pulls = await cloud.api("/pulls?state=open&per_page=100");
  for (const pr of pulls
    .filter((p) => p.labels.some((l) => l.name === "queue:ready"))
    .slice(0, 50)) {
    const existing = state.entries.find(
      (e) => e.number === pr.number && e.head === pr.head.sha,
    );
    if (!existing && !pr.draft) await queue.submit(pr.number);
  }
  for (let attempt = 0; attempt < 3; attempt++) {
    const before = JSON.stringify(state.entries.map((e) => [e.head, e.phase]));
    await queue.advance();
    if (
      before === JSON.stringify(state.entries.map((e) => [e.head, e.phase])) ||
      state.entries.some((e) => e.phase === "testing")
    )
      break;
  }
  if (
    state.entries.some((e) => e.phase === "merged") &&
    !state.release &&
    process.env.QUEUE_RELEASE_ENABLED === "true"
  )
    await cloud.api("/actions/workflows/queue-release.yml/dispatches", "POST", {
      ref: "main",
    });
} else if (mode === "select-release") {
  const selected = await queue.selectRelease(process.env.GITHUB_RUN_ID);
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
  const receipt = JSON.parse(await readFile("release-receipt.json", "utf8"));
  let acceptance = {};
  try {
    acceptance = JSON.parse(await readFile("release-acceptance.json", "utf8"));
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  await queue.finishRelease(
    process.env.GITHUB_RUN_ID,
    !!acceptance.passed && !!receipt.canonicalVerified,
    !!acceptance.cleanupComplete && !!acceptance.recordsRemoved,
    receipt,
  );
} else
  throw Error(
    "Choose controller, init, select-release, finish-release, submit, or status.",
  );
await writeFile("queue-receipt.json", JSON.stringify(state, null, 2) + "\n");
