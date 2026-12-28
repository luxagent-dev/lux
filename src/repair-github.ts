import { execFile } from "node:child_process";
import { ensure } from "./domain.ts";
import type { Run } from "./domain.ts";
import type { Storage } from "./storage.ts";
import type { PostgresStore } from "./postgres.ts";
import {
  gh,
  github,
  githubClient,
  userAccessToken,
} from "./github-deployments.ts";
import type { GithubRequest } from "./github-deployments.ts";
import { localRuntime } from "./runtime.ts";
import {
  regressionPath,
  repairEvidencePath,
  repairPayloadSchema,
  repairFilePath,
  repairSubmissionSchema,
  repairWorkspaceConfig,
  testRepairPayloadSchema,
} from "./repair-plan.ts";
import { fixPathProblem, safeOutput } from "./repository-test-rules.ts";
import type { RepairSettings, RepairResult } from "./repair-plan.ts";
export async function repairGithub(
  store: PostgresStore,
  settings: RepairSettings,
  signal?: AbortSignal,
): Promise<GithubRequest> {
  signal?.throwIfAborted();
  if (settings.installationId) {
    const token = await userAccessToken(store, settings.installationId, signal);
    let permitted = false;
    for (let page = 1; page <= 10; page++) {
      const value = await github(
        gh.installations,
        `/user/installations?per_page=100&page=${page}`,
        token,
        { signal },
      );
      const installation = value.installations.find(
        (item) => item.id === settings.installationId,
      );
      if (installation) {
        permitted =
          installation.permissions?.contents === "write" &&
          installation.permissions?.pull_requests === "write";
        break;
      }
      if (value.installations.length < 100) break;
    }
    ensure(
      permitted,
      "The connected GitHub app needs Contents and Pull requests write access.",
      409,
    );
    return githubClient(token, signal);
  }
  ensure(
    localRuntime() && process.env.LUX_REPAIR_GH_CLI === "1",
    "Connect GitHub with repository contents and pull request write access before enabling fixes.",
    409,
  );
  return async (path, method = "GET", body) => {
    const args = ["api", path, "--method", method];
    if (body) args.push("--input", "-");
    return new Promise<unknown>((accept, reject) => {
      const child = execFile(
        "gh",
        args,
        { timeout: 12000, maxBuffer: 3_000_000, signal },
        (error, out) =>
          error
            ? reject(new Error("GitHub could not complete the repair request."))
            : accept(JSON.parse(out || "{}")),
      );
      if (body) child.stdin!.end(JSON.stringify(body));
    });
  };
}
export async function validateRepairRepository(
  api: GithubRequest,
  repository: string | undefined,
): Promise<{ full_name: string; default_branch: string }> {
  ensure(repository, "Choose a GitHub repository before enabling fixes.", 409);
  const repo = gh.repository.parse(await api(`/repos/${repository}`));
  ensure(
    repo.full_name?.toLowerCase() === repository.toLowerCase() &&
      typeof repo.default_branch === "string" &&
      repo.permissions?.push,
    `The connected GitHub account cannot push branches to ${repository}.`,
    409,
  );
  ensure(
    !repo.private,
    `${repository} is private. Draft fixes currently support public repositories only.`,
    409,
  );
  return { full_name: repository, default_branch: repo.default_branch };
}
export async function publishRepair(
  store: Storage,
  run: Run,
  raw: unknown,
  api: GithubRequest,
): Promise<RepairResult> {
  ensure(
    Buffer.byteLength(JSON.stringify(raw)) < 3_500_000,
    "Repair upload is too large.",
  );
  if (run.repair?.repositoryTest) return publishTestedFix(store, run, raw, api);
  const payload = repairPayloadSchema.parse(raw);
  repairSubmissionSchema.parse({
    summary: payload.summary,
    description: payload.description,
    kind: payload.kind,
    focus: payload.focus,
  });
  ensure(run.repair, "This is not a repair run.");
  const plan = run.repair;
  const baseline = payload.checks.findLast((c) => c.name === "before");
  ensure(
    baseline &&
      baseline.code !== 0 &&
      /AssertionError|assertion|expect\(/i.test(baseline.output),
    "A failing baseline assertion is required.",
  );
  const workspace = repairWorkspaceConfig(plan.workspace);
  for (const name of ["after", ...workspace.checkScripts])
    ensure(
      payload.checks.findLast((c) => c.name === name)?.code === 0,
      `${name} must pass before publication.`,
    );
  ensure(
    new Set(payload.files.map((f) => f.path)).size === payload.files.length,
    "Duplicate source files.",
  );
  for (const file of payload.files) {
    repairFilePath(file.path, workspace.sourcePaths);
    ensure(
      Buffer.from(file.content, "base64").length <= 200000,
      "Source file is too large.",
    );
  }
  ensure(
    payload.files.some((f) => f.path === regressionPath) &&
      (plan.pullNumber || payload.files.some((f) => f.path !== regressionPath)),
    "Both a fix and its regression check are required.",
  );
  ensure(
    /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(plan.repository) &&
      /^lux\/fix-[a-f0-9-]{36}$/.test(plan.branch),
    "Invalid repair branch.",
  );
  for (const phase of ["before", "after"] as const) {
    const media = payload.media[phase];
    ensure(
      media.path === repairEvidencePath(run.id, phase, payload.kind),
      "Evidence path is outside this run.",
    );
    const bytes = Buffer.from(media.content, "base64");
    ensure(
      bytes.length > 100 && bytes.length < 8_000_000,
      "Invalid evidence size.",
    );
    ensure(
      payload.kind === "image"
        ? bytes
            .subarray(0, 8)
            .equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))
        : bytes.subarray(4, 8).toString() === "ftyp",
      "Invalid evidence format.",
    );
  }
  const start = await claimPublication(store, run, api);
  if ("result" in start) return start.result;
  const { commit } = await commitFiles(store, run, api, start.tree, [
    ...payload.files,
    payload.media.before,
    payload.media.after,
  ]);
  const mediaUrl = (phase: "before" | "after") =>
    `https://raw.githubusercontent.com/${plan.repository}/${commit}/${payload.media[phase].path}`;
  const manifest = {
    commit,
    kind: payload.kind,
    before: mediaUrl("before"),
    after: mediaUrl("after"),
    ...(payload.focus ? { focus: payload.focus } : {}),
    summary: payload.summary,
    steps: [plan.steps],
  };
  const body = `${payload.description}\n\n${run.execution === "openai_hosted" ? `The agent reported that the regression failed before the fix and passed after it, and that these checks passed: ${workspace.checkScripts.join(", ") || "none configured"}.` : "The same regression failed before the fix and passed after it. Repository tests, type checks, and the UI check passed in the isolated repair worker."} These are local checks, not deployment proof.\n\n[Before](${mediaUrl("before")}) · [After](${mediaUrl("after")})\n\nLux finding: ${plan.findingId}\n\n\`\`\`patch-review\n${JSON.stringify(manifest, null, 2)}\n\`\`\`\n`;
  return openPullRequest(store, run, api, commit, body);
}

// Reads GitHub, then claims the publication just before the first write. A failed
// read leaves the fix retryable; a failed write may have reached GitHub, so it
// does not.
async function claimPublication(
  store: Storage,
  run: Run,
  api: GithubRequest,
): Promise<{ result: RepairResult } | { tree: string }> {
  const plan = run.repair!;
  const baseBranch = plan.baseBranch || "main";
  const publishedOrReady = async () => {
    const current = await store.get("run", run.id);
    if (current.repairResult) return current.repairResult;
    ensure(
      ["running", "verifying"].includes(current.state) &&
        Date.now() < current.deadline,
      "Repair is no longer active.",
      409,
    );
    ensure(
      !current.repairPublishing,
      "A prior publication has an unknown result. Inspect the Lux branch before another attempt.",
      409,
    );
  };
  const earlier = await publishedOrReady();
  if (earlier) return { result: earlier };
  const prefix = `/repos/${plan.repository}`;
  const base = gh.ref.parse(await api(prefix + `/git/ref/heads/${baseBranch}`));
  ensure(
    base.object.sha === plan.baseSha,
    `${baseBranch} changed. Review and restart this fix on the latest base.`,
    409,
  );
  if (plan.pullNumber) {
    const pr = gh.pull.parse(await api(prefix + `/pulls/${plan.pullNumber}`));
    ensure(
      pr.state === "open" &&
        pr.head.ref === plan.branch &&
        pr.head.sha === plan.startSha &&
        pr.base.ref === baseBranch,
      "The reviewed PR changed. Reload before updating it.",
      409,
    );
  }
  const parent = gh.commit.parse(
    await api(prefix + `/git/commits/${plan.startSha}`),
  );
  const claimed = await store.transaction(async () => {
    const result = await publishedOrReady();
    if (!result) await store.update("run", run.id, { repairPublishing: true });
    return result;
  });
  if (claimed) return { result: claimed };
  return { tree: parent.tree.sha };
}

async function commitFiles(
  store: Storage,
  run: Run,
  api: GithubRequest,
  baseTree: string,
  files: { path: string; content: string; mode: string }[],
) {
  const plan = run.repair!;
  const prefix = `/repos/${plan.repository}`;
  const entries = [];
  for (const file of files) {
    const blob = gh.sha.parse(
      await api(prefix + "/git/blobs", "POST", {
        content: file.content,
        encoding: "base64",
      }),
    );
    entries.push({
      path: file.path,
      mode: file.mode,
      type: "blob",
      sha: blob.sha,
    });
  }
  const tree = gh.sha.parse(
    await api(prefix + "/git/trees", "POST", {
      base_tree: baseTree,
      tree: entries,
    }),
  );
  const commit = gh.sha.parse(
    await api(prefix + "/git/commits", "POST", {
      message: plan.title,
      tree: tree.sha,
      parents: [plan.startSha],
    }),
  );
  // If a response is lost after this, the commit ID shows what was published.
  await store.update("run", run.id, { repairCommit: commit.sha });
  await api(
    prefix + (plan.pullNumber ? `/git/refs/heads/${plan.branch}` : "/git/refs"),
    plan.pullNumber ? "PATCH" : "POST",
    plan.pullNumber
      ? { sha: commit.sha, force: false }
      : { ref: `refs/heads/${plan.branch}`, sha: commit.sha },
  );
  return { commit: commit.sha };
}

async function openPullRequest(
  store: Storage,
  run: Run,
  api: GithubRequest,
  commit: string,
  body: string,
) {
  const plan = run.repair!;
  const prefix = `/repos/${plan.repository}`;
  const baseBranch = plan.baseBranch || "main";
  const pr = gh.publishedPull.parse(
    await api(
      prefix + (plan.pullNumber ? `/pulls/${plan.pullNumber}` : "/pulls"),
      plan.pullNumber ? "PATCH" : "POST",
      {
        title: plan.title,
        body,
        ...(plan.pullNumber
          ? {}
          : { head: plan.branch, base: baseBranch, draft: true }),
      },
    ),
  );
  ensure(
    pr.head.sha === commit,
    "Published PR head does not match the checked fix.",
    409,
  );
  const result: RepairResult = {
    number: pr.number,
    url: pr.html_url,
    commit,
    state: pr.draft ? "draft" : "review",
  };
  await store.update("run", run.id, { repairResult: result });
  await store.event(run.id, `Draft PR #${pr.number} is available for review.`);
  return result;
}

// Repository code printed this. The fence is longer than any inside it, so the
// text can't leave its block.
function outputBlock(label: string, output: string) {
  const longest = Math.max(
    2,
    ...[...output.matchAll(/`+/g)].map(([run]) => run.length),
  );
  const fence = "`".repeat(longest + 1);
  return `<details>\n<summary>${label}</summary>\n\n${fence}text\n${output}\n${fence}\n\n</details>`;
}

/** Publishes a fix of a repository project, with the test that shows the bug. */
async function publishTestedFix(
  store: Storage,
  run: Run,
  raw: unknown,
  api: GithubRequest,
) {
  const payload = testRepairPayloadSchema.parse(raw);
  const plan = run.repair!;
  const { saved, marker } = plan.repositoryTest!;
  const { sourcePaths, checkScripts } = repairWorkspaceConfig(plan.workspace);
  ensure(
    /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(plan.repository) &&
      /^lux\/fix-[a-f0-9-]{36}$/.test(plan.branch),
    "Invalid repair branch.",
  );
  const { testResult } = await store.get("run", run.id);
  ensure(
    saved &&
      testResult?.status === "reproduced" &&
      testResult.fix?.status === "passes",
    "The test must fail without this fix and pass with it.",
    409,
  );
  const code = (name: string) =>
    payload.checks.findLast((check) => check.name === name)?.code;
  ensure(
    (code("before") ?? 0) !== 0 &&
      ["after", ...checkScripts].every((name) => code(name) === 0),
    "Every check must pass before publication.",
    409,
  );
  const test = payload.files.filter((item) => item.path === saved.path);
  const sources = payload.files.filter((item) => item.path !== saved.path);
  ensure(
    test.length === 1 &&
      payload.test.path === saved.path &&
      Buffer.from(test[0]!.content, "base64").toString("utf8") ===
        saved.content &&
      saved.content.includes(marker),
    "The fix changed the saved test.",
    409,
  );
  ensure(sources.length, "A source fix is required.");
  ensure(
    new Set(sources.map((item) => item.path)).size === sources.length,
    "Duplicate source files.",
  );
  for (const item of sources) {
    const problem = fixPathProblem(item.path, sourcePaths);
    ensure(!problem, problem!, 409);
    ensure(
      Buffer.from(item.content, "base64").length <= 200000,
      "Source file is too large.",
    );
  }
  const start = await claimPublication(store, run, api);
  if ("result" in start) return start.result;
  const { commit } = await commitFiles(
    store,
    run,
    api,
    start.tree,
    payload.files.map((item) => ({ ...item, mode: "100644" })),
  );
  const scripts = checkScripts.map((name) => `\`${name}\``).join(", ");
  const description = safeOutput(payload.description, 6000);
  const setupChange =
    payload.setupChange && safeOutput(payload.setupChange, 1000);
  const body = [
    description,
    `**The bug:** \`${saved.path}\` reproduces it. The test fails on ${plan.baseSha.slice(0, 7)}, without this fix.`,
    `**The fix:** the same test passes with it.${scripts ? ` These scripts pass too: ${scripts}.` : ""}`,
    setupChange
      ? `**Still needed:** ${setupChange}\n\nLux doesn't change files that decide how tests run, so make this change yourself.`
      : "",
    "The agent ran these in a sandbox and reported the results. Review the change before you merge it.",
    testResult.output
      ? outputBlock("Test output without the fix", testResult.output)
      : "",
    testResult.fix.output
      ? outputBlock("Test output with the fix", testResult.fix.output)
      : "",
    `Lux finding: ${plan.findingId}\n\nCommit: ${commit}`,
  ]
    .filter(Boolean)
    .join("\n\n");
  if (setupChange) {
    const finding = await store.get("finding", plan.findingId);
    if (finding.fixTest?.runId === run.id)
      await store.update("finding", finding.id, {
        fixTest: { ...finding.fixTest, setupChange },
      });
  }
  return openPullRequest(store, run, api, commit, body);
}
