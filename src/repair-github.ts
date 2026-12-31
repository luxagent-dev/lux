import { execFile } from "node:child_process";
import { stripVTControlCharacters } from "node:util";
import { ensure, UserError } from "./domain.ts";
import type { Run } from "./domain.ts";
import type { Storage } from "./storage.ts";
import type { PostgresStore } from "./postgres.ts";
import {
  gh,
  github,
  githubClient,
  installationAccessToken,
  userAccessToken,
} from "./github-deployments.ts";
import type { GithubRequest } from "./github-deployments.ts";
import { HOSTED_SERVER, LUX_AUTHOR } from "./hosted-service.ts";
import { localRuntime } from "./runtime.ts";
import {
  regressionPath,
  repairCheckNames,
  repairEvidencePath,
  repairPayloadSchema,
  repairFilePath,
  repairSubmissionSchema,
  repairWorkspaceConfig,
} from "./repair-plan.ts";
import type {
  RepairPayload,
  RepairSettings,
  RepairResult,
} from "./repair-plan.ts";
const assertionFailure = /AssertionError|assertion|expect\(/i;
/** The few lines of each check's output that show its result. */
function checkLog(checks: RepairPayload["checks"], names: string[]) {
  const labels: Record<string, string> = {
    before: "Before the fix",
    after: "After the fix",
  };
  return names
    .map((name) => {
      const check = checks.findLast((c) => c.name === name)!;
      const lines = stripVTControlCharacters(check.output)
        // A fence in the output would end the log's own code block.
        .replaceAll("```", "'''")
        .trim()
        .split("\n")
        .map((line) => line.slice(0, 200));
      const failure = lines.findIndex((line) => assertionFailure.test(line));
      const shown =
        check.code !== 0 && failure >= 0
          ? lines.slice(failure, failure + 8)
          : lines.slice(-8);
      return `${labels[name] || name} (${check.code ? "failed" : "passed"})\n${shown.join("\n")}`;
    })
    .join("\n\n");
}
export async function repairGithub(
  store: PostgresStore,
  settings: RepairSettings,
  signal?: AbortSignal,
): Promise<GithubRequest> {
  const { api, permitted } = await repairConnection(store, settings, signal);
  await permitted;
  return api;
}
// The same, with a repository the person can push to. GitHub answers both
// questions at once. Missing app access is reported first.
export async function repairRepository(
  store: PostgresStore,
  settings: RepairSettings,
  repository: string | undefined,
) {
  const { api, permitted } = await repairConnection(store, settings);
  const reading = validateRepairRepository(api, repository);
  reading.catch(() => {});
  await permitted;
  return { api, repo: await reading };
}
async function repairConnection(
  store: PostgresStore,
  settings: RepairSettings,
  signal?: AbortSignal,
): Promise<{ api: GithubRequest; permitted?: Promise<void> }> {
  signal?.throwIfAborted();
  if (settings.installationId) {
    const token = await userAccessToken(store, settings.installationId, signal);
    return {
      api: githubClient(token, signal),
      permitted: requireRepairPermission(
        settings.installationId,
        token,
        signal,
      ),
    };
  }
  ensure(
    localRuntime() && process.env.LUX_REPAIR_GH_CLI === "1",
    "Connect GitHub with repository contents and pull request write access before enabling fixes.",
    409,
  );
  const api: GithubRequest = async (path, method = "GET", body) => {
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
  return { api };
}
async function requireRepairPermission(
  installationId: number,
  token: string,
  signal?: AbortSignal,
) {
  let permitted = false;
  for (let page = 1; page <= 10; page++) {
    const value = await github(
      gh.installations,
      `/user/installations?per_page=100&page=${page}`,
      token,
      { signal },
    );
    const installation = value.installations.find(
      (item) => item.id === installationId,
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
}
export const PRIVATE_FIX_MESSAGE =
  "Draft fixes are not available for private repositories yet.";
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
/**
 * Publishes as the Lux app, so its pull requests carry the app's name. The
 * person who connected GitHub must still be able to push to the repository.
 */
export async function repairPublisher(
  store: PostgresStore,
  run: Run,
): Promise<GithubRequest> {
  const project = await store.get("project", run.snapshot.project.id);
  const settings = project.repairSettings;
  const repository = run.repair?.repository;
  ensure(
    repository &&
      settings?.enabled &&
      settings.repository === repository &&
      settings.installationId ===
        run.snapshot.project.repairSettings?.installationId,
    "Repair access changed. Review the project before publishing.",
    409,
  );
  const { api: person } = await repairRepository(store, settings, repository);
  if (!settings.installationId) return person;
  return githubClient(
    await installationAccessToken(settings.installationId, repository, {
      contents: "write",
      pull_requests: "write",
    }),
  );
}
// Only for optional attribution reads. A missing profile must not stall the
// workspace transaction or discard a finished fix. Never mask an access denial.
export async function creditLookup<T>(read: () => Promise<T>) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      read(),
      new Promise<undefined>((resolve) => {
        timer = setTimeout(() => resolve(undefined), 2000);
      }),
    ]);
  } catch (error) {
    if (error instanceof UserError && error.status === 403) throw error;
    return undefined;
  } finally {
    clearTimeout(timer);
  }
}

// A signing rule on the base can also block merging an unsigned fix. GitHub
// returns active rulesets even for a branch that hasn't been created yet.
async function requiresSignature(
  api: GithubRequest,
  prefix: string,
  branch: string,
) {
  const path = `${prefix}/rules/branches/${encodeURIComponent(branch)}`;
  for (let page = 1; page <= 10; page++) {
    const rules = gh.branchRules.safeParse(
      await creditLookup(() => api(`${path}?per_page=100&page=${page}`)),
    );
    if (
      !rules.success ||
      rules.data.some((rule) => rule.type === "required_signatures")
    )
      return true;
    if (rules.data.length < 100) return false;
  }
  // Keep app signing if the list is too large to check in full.
  return true;
}

async function commitCredit(
  run: Run,
  api: GithubRequest,
  prefix: string,
  baseBranch: string,
) {
  const id = run.repairRequesterId;
  let requester;
  if (id && Number.isSafeInteger(id) && id > 0) {
    const account = gh.contributor.safeParse(
      await creditLookup(() => api(`/user/${id}`)),
    );
    if (account.success && account.data.id === id) {
      const name = account.data.login;
      requester = { name, email: `${id}+${name}@users.noreply.github.com` };
    }
  }
  // GitHub signs app commits only when it sets both identities. Keep that
  // default for unattended work and when either branch requires signing.
  const signAsApp =
    run.snapshot.project.repairSettings?.installationId &&
    (!requester ||
      (
        await Promise.all(
          [baseBranch, run.repair!.branch].map((branch) =>
            requiresSignature(api, prefix, branch),
          ),
        )
      ).includes(true));
  const coauthor = signAsApp ? requester : requester && LUX_AUTHOR;
  return {
    identities: signAsApp
      ? {}
      : { author: requester ?? LUX_AUTHOR, committer: LUX_AUTHOR },
    trailer: coauthor
      ? `\n\nCo-authored-by: ${coauthor.name} <${coauthor.email}>`
      : "",
  };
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
    baseline && baseline.code !== 0 && assertionFailure.test(baseline.output),
    "A failing baseline assertion is required.",
  );
  const workspace = repairWorkspaceConfig(plan.workspace);
  const baseBranch = plan.baseBranch || "main";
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
  if (earlier) return earlier;
  const prefix = `/repos/${plan.repository}`;
  // Ask together, then check the answers in this order.
  const reads = {
    base: api(prefix + `/git/ref/heads/${baseBranch}`),
    pull: plan.pullNumber
      ? api(prefix + `/pulls/${plan.pullNumber}`)
      : undefined,
    parent: api(prefix + `/git/commits/${plan.startSha}`),
    credit: commitCredit(run, api, prefix, baseBranch),
  };
  for (const read of Object.values(reads)) read?.catch(() => {});
  const base = gh.ref.parse(await reads.base);
  ensure(
    base.object.sha === plan.baseSha,
    `${baseBranch} changed. Review and restart this fix on the latest base.`,
    409,
  );
  if (reads.pull) {
    const pr = gh.pull.parse(await reads.pull);
    ensure(
      pr.state === "open" &&
        pr.head.ref === plan.branch &&
        pr.head.sha === plan.startSha &&
        pr.base.ref === baseBranch,
      "The reviewed PR changed. Reload before updating it.",
      409,
    );
  }
  const parent = gh.commit.parse(await reads.parent);
  const credit = await reads.credit;
  // Claim after every read and just before the first write. A failed read leaves
  // the fix retryable; a failed write may have reached GitHub, so it does not.
  const claimed = await store.transaction(async () => {
    const result = await publishedOrReady();
    if (!result) await store.update("run", run.id, { repairPublishing: true });
    return result;
  });
  if (claimed) return claimed;
  const entries = [];
  for (const file of [
    ...payload.files,
    payload.media.before,
    payload.media.after,
  ]) {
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
  // Name the fix, not the bug, unless the agent wrote more than a title.
  const summary = payload.summary.replace(/\.$/, "");
  // Both the summary and the original finding are untrusted. Only Lux may
  // append Git trailers after the single subject line.
  const title =
    summary.length <= 100 && !/[\r\n]/.test(summary)
      ? summary
      : plan.title.replace(/[\r\n]+/g, " ");
  const tree = gh.sha.parse(
    await api(prefix + "/git/trees", "POST", {
      base_tree: parent.tree.sha,
      tree: entries,
    }),
  );
  const commit = gh.sha.parse(
    await api(prefix + "/git/commits", "POST", {
      ...credit.identities,
      message: title + credit.trailer,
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
  const mediaUrl = (phase: "before" | "after") =>
    `https://raw.githubusercontent.com/${plan.repository}/${commit.sha}/${payload.media[phase].path}`;
  const manifest = {
    commit: commit.sha,
    kind: payload.kind,
    before: mediaUrl("before"),
    after: mediaUrl("after"),
    ...(payload.focus ? { focus: payload.focus } : {}),
    summary: payload.summary,
    steps: [plan.steps],
  };
  const body = [
    payload.description,
    "## Evidence",
    payload.kind === "image"
      ? `| Before | After |\n| --- | --- |\n| ![Before](${mediaUrl("before")}) | ![After](${mediaUrl("after")}) |`
      : `Recordings: [before](${mediaUrl("before")}) and [after](${mediaUrl("after")})`,
    run.execution === "openai_hosted"
      ? "Results reported by Lux's agent:"
      : "Results from Lux's isolated repair worker:",
    `\`\`\`text\n${checkLog(payload.checks, repairCheckNames(workspace))}\n\`\`\``,
    "Not tested on a deployed site.",
    `Found and fixed by [Lux](${HOSTED_SERVER})`,
    // The review page reads this block. Escape ">" so no text in it can end
    // the comment that hides it from readers.
    `<!--\n\`\`\`patch-review\n${JSON.stringify(manifest, null, 2).replaceAll(">", "\\u003e")}\n\`\`\`\n-->\n`,
  ].join("\n\n");
  const pr = gh.publishedPull.parse(
    await api(
      prefix + (plan.pullNumber ? `/pulls/${plan.pullNumber}` : "/pulls"),
      plan.pullNumber ? "PATCH" : "POST",
      {
        title,
        body,
        ...(plan.pullNumber
          ? {}
          : { head: plan.branch, base: baseBranch, draft: true }),
      },
    ),
  );
  ensure(
    pr.head.sha === commit.sha,
    "Published PR head does not match the checked fix.",
    409,
  );
  const result: RepairResult = {
    number: pr.number,
    url: pr.html_url,
    commit: commit.sha,
    state: pr.draft ? "draft" : "review",
  };
  await store.transaction(async () => {
    const published = await store.update("run", run.id, {
      repairResult: result,
    });
    await store.recordPublication?.(published, pr.id);
  });
  await store.event(run.id, `Draft PR #${pr.number} is available for review.`);
  return result;
}
