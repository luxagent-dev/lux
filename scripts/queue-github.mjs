import assert from "node:assert/strict";
import { createSign } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout } from "node:timers/promises";
import { emptyState } from "./queue-core.mjs";
import { batchSource } from "./batch-release.mjs";
import { get, list } from "./ci-store.mjs";
import { repository } from "../src/repository.ts";

export { repository };
const root = `/repos/${repository}`;
// Queue errors are persisted and posted to checks. Only pass through known
// GitHub messages, which cannot echo credentials or request contents.
const safeErrorMessages = new Set([
  "Bad credentials",
  "Base branch was modified. Review and try the merge again",
  "Base branch not found",
  "Head branch was modified. Review and try the merge again",
  "Merge conflict",
  "Not Found",
  "Pull Request is not mergeable",
  "Reference already exists",
  "Reference does not exist",
  "Resource not accessible by integration",
  "Server Error",
  "Validation Failed",
]);
// The state branch holds no app. Without this file, Vercel starts a preview
// build for every state update, and each one fails.
const stateFiles = (content) =>
  [
    ["state.json", content],
    ["vercel.json", '{\n  "git": { "deploymentEnabled": false }\n}\n'],
  ].map(([path, text]) => ({
    path,
    mode: "100644",
    type: "blob",
    content: text,
  }));

export class GithubQueue {
  constructor(options = {}) {
    this.options = options;
    this.parent = null;
    this.savedState = null;
  }
  async token() {
    if (this.options.readToken) return this.options.readToken;
    if (this.accessToken) return this.accessToken;
    const appId = this.options.appId || process.env.QUEUE_APP_ID;
    const installationId =
      this.options.installationId || process.env.QUEUE_INSTALLATION_ID;
    const key = this.options.privateKey || process.env.QUEUE_APP_PRIVATE_KEY;
    assert(appId && installationId && key, "The queue app is not configured.");
    const now = Math.floor(Date.now() / 1000);
    const encode = (value) =>
      Buffer.from(JSON.stringify(value)).toString("base64url");
    const data = `${encode({ alg: "RS256", typ: "JWT" })}.${encode({ iat: now - 60, exp: now + 540, iss: appId })}`;
    const jwt = `${data}.${createSign("RSA-SHA256").update(data).sign(key.replace(/\\n/g, "\n"), "base64url")}`;
    const response = await fetch(
      `https://api.github.com/app/installations/${installationId}/access_tokens`,
      {
        method: "POST",
        headers: {
          authorization: `Bearer ${jwt}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          repositories: ["lux"],
          permissions: {
            contents: "write",
            pull_requests: "write",
            checks: "write",
            actions: "write",
            workflows: "write",
          },
        }),
        signal: AbortSignal.timeout(20000),
        redirect: "error",
      },
    );
    assert(response.ok, `Queue authentication failed (${response.status}).`);
    this.accessToken = (await response.json()).token;
    assert(this.accessToken);
    return this.accessToken;
  }
  async api(path, method = "GET", body, missing = false, signal) {
    assert(
      !this.options.readToken || method === "GET",
      "A read-only queue client cannot change GitHub.",
    );
    let response;
    try {
      response = await fetch(
        `https://api.github.com${path.startsWith("/repos/") ? path : root + path}`,
        {
          method,
          headers: {
            authorization: `Bearer ${await this.token()}`,
            accept: "application/vnd.github+json",
            "content-type": "application/json",
            "x-github-api-version": "2026-03-10",
          },
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
          signal: signal ?? AbortSignal.timeout(20000),
          redirect: "error",
        },
      );
    } catch (error) {
      error.uncertain = method !== "GET";
      throw error;
    }
    if (response.status === 404 && missing) return null;
    if (!response.ok) {
      const reply = await response.json().catch(() => null);
      // GitHub answers 422, not 404, when the branch to delete is already gone.
      if (
        response.status === 422 &&
        missing &&
        method === "DELETE" &&
        reply?.message === "Reference does not exist"
      )
        return null;
      const message = String(reply?.message ?? "").replace(/\.$/, "");
      const detail = safeErrorMessages.has(message) ? ` ${message}.` : "";
      throw Object.assign(
        Error(`GitHub ${method} ${path} failed (${response.status}).${detail}`),
        {
          status: response.status,
          uncertain: method !== "GET" && response.status >= 500,
        },
      );
    }
    if (response.status === 204) return null;
    try {
      return await response.json();
    } catch (error) {
      error.uncertain = method !== "GET";
      throw error;
    }
  }
  async dispatchRelease() {
    // The queue-control lock serializes this check and dispatch.
    const active = await Promise.all(
      ["queued", "in_progress", "waiting", "pending", "requested"].map(
        (status) =>
          this.api(
            `/actions/workflows/queue-release.yml/runs?branch=main&status=${status}&per_page=1`,
          ),
      ),
    );
    if (
      active.some((result) =>
        result.workflow_runs.some((run) => run.status !== "completed"),
      )
    )
      return;
    await this.api("/actions/workflows/queue-release.yml/dispatches", "POST", {
      ref: "main",
    });
  }
  async init() {
    if (
      await this.api("/git/ref/heads/lux-queue-state", "GET", undefined, true)
    )
      return;
    const tree = await this.api("/git/trees", "POST", {
      tree: stateFiles(JSON.stringify(emptyState(), null, 2)),
    });
    const commit = await this.api("/git/commits", "POST", {
      message: "Initialize the Lux merge and release queue",
      tree: tree.sha,
      parents: [],
    });
    await this.api("/git/refs", "POST", {
      ref: "refs/heads/lux-queue-state",
      sha: commit.sha,
    });
  }
  async load() {
    const ref = await this.api("/git/ref/heads/lux-queue-state");
    this.parent = ref.object.sha;
    let file = await this.api(`/contents/state.json?ref=${this.parent}`);
    if (file.encoding === "none") {
      assert.match(file.sha, /^[a-f0-9]{40}$/);
      file = await this.api(`/git/blobs/${file.sha}`);
      assert.equal(file.encoding, "base64");
    }
    const state = JSON.parse(Buffer.from(file.content, "base64").toString());
    assert.equal(state.version, 1);
    assert(Array.isArray(state.entries));
    this.savedState = JSON.stringify(state, null, 2) + "\n";
    return state;
  }
  async save(state) {
    const ref = await this.api("/git/ref/heads/lux-queue-state");
    assert.equal(
      ref.object.sha,
      this.parent,
      "Queue state changed. Resume from its current commit.",
    );
    const content = JSON.stringify(state, null, 2) + "\n";
    if (content === this.savedState) return;
    const parent = await this.api(`/git/commits/${this.parent}`);
    const input = {
      base_tree: parent.tree.sha,
      tree: stateFiles(content),
    };
    let tree;
    try {
      tree = await this.api("/git/trees", "POST", input);
    } catch (error) {
      if (!error.uncertain) throw error;
      // Git trees are immutable: repeating identical inputs cannot move a ref
      // or dispatch another job. Never retry the branch update below.
      await setTimeout(1000);
      tree = await this.api("/git/trees", "POST", input);
    }
    const commit = await this.api("/git/commits", "POST", {
      message: "Update the Lux queue",
      tree: tree.sha,
      parents: [this.parent],
    });
    await this.api("/git/refs/heads/lux-queue-state", "PATCH", {
      sha: commit.sha,
      force: false,
    });
    this.parent = commit.sha;
    this.savedState = content;
  }
  async main() {
    return (await this.api("/git/ref/heads/main")).object.sha;
  }
  async tree(sha) {
    return (await this.api(`/git/commits/${sha}`)).tree.sha;
  }
  async pull(number) {
    assert(Number.isSafeInteger(number) && number > 0);
    const pr = await this.api(`/pulls/${number}`);
    const limit = batchSource({ head: pr.head.sha, headRef: pr.head.ref })
      ? 3000
      : 300;
    assert(
      Number.isInteger(pr.changed_files) &&
        pr.changed_files >= 0 &&
        pr.changed_files <= limit,
      "This pull request is too large for automatic admission.",
    );
    const files = [];
    for (let page = 1; page <= Math.ceil(pr.changed_files / 100); page++) {
      const batch = await this.api(
        `/pulls/${number}/files?per_page=100&page=${page}`,
      );
      files.push(...batch.map((f) => f.filename));
    }
    assert.equal(
      files.length,
      pr.changed_files,
      "The pull request file list is incomplete. Read its current state again.",
    );
    return {
      number,
      head: pr.head.sha,
      headRef: pr.head.ref,
      draft: pr.draft,
      state: pr.state,
      base: pr.base.ref,
      repository: pr.head.repo?.full_name,
      files,
      merged: pr.merged,
      mergeSha: pr.merge_commit_sha,
      labels: pr.labels.map((l) => l.name),
    };
  }
  async ready(entry) {
    // A pinned dev snapshot goes directly to full integration. Its exact tree,
    // mandatory security approval and quality checks belong to that integration;
    // the promotion PR's duplicate lightweight Check cannot add coverage.
    if (entry.devSha) return true;
    const runs = await this.api(
      `/actions/workflows/check.yml/runs?event=pull_request&head_sha=${entry.head}&per_page=10`,
    );
    const run = runs.workflow_runs.find((r) => r.head_sha === entry.head);
    if (run?.conclusion !== "success") return false;
    const checks = await this.api(
      `/commits/${entry.head}/check-runs?per_page=100`,
    );
    return !checks.check_runs.some(
      (c) =>
        c.app?.slug !== process.env.QUEUE_APP_SLUG &&
        ["failure", "timed_out", "cancelled", "action_required"].includes(
          c.conclusion,
        ),
    );
  }
  async candidate(number, base, head) {
    const branch = `lux-queue/candidate/${number}-${head.slice(0, 12)}-${base.slice(0, 12)}`;
    const existing = await this.api(
      `/git/ref/heads/${branch}`,
      "GET",
      undefined,
      true,
    );
    if (!existing)
      await this.api("/git/refs", "POST", {
        ref: `refs/heads/${branch}`,
        sha: base,
      });
    const input = {
      base: branch,
      head,
      commit_message: `Integrate Lux pull request #${number}`,
    };
    const retryUntil = performance.now() + 3000;
    const retryDelays = [250, 750, 1500];
    let merged;
    let signal;
    for (let attempt = 0; ; attempt++) {
      try {
        merged = await this.api("/merges", "POST", input, false, signal);
        break;
      } catch (error) {
        const delay = retryDelays[attempt];
        // A newly created ref can take a moment to become visible to /merges.
        if (
          existing ||
          error.status !== 404 ||
          error.uncertain ||
          delay === undefined ||
          performance.now() + delay >= retryUntil
        )
          throw error;
        await setTimeout(delay);
        const remaining = Math.floor(retryUntil - performance.now());
        if (remaining <= 0) throw error;
        signal = AbortSignal.timeout(remaining);
      }
    }
    const sha =
      merged?.sha || (await this.api(`/git/ref/heads/${branch}`)).object.sha;
    const commit = await this.api(`/git/commits/${sha}`);
    assert(
      commit.parents.some((p) => p.sha === base) &&
        commit.parents.some((p) => p.sha === head),
      "Candidate parents do not match the submitted head and base.",
    );
    return { sha, tree: commit.tree.sha, base, head, branch };
  }
  async dispatch(entry) {
    const existing = await this.integration(entry);
    if (existing) return;
    await this.api(
      "/actions/workflows/queue-integration.yml/dispatches",
      "POST",
      {
        ref: "main",
        inputs: {
          candidate: entry.candidate.sha,
          attempt: String(entry.attempts || 1),
        },
      },
    );
  }
  // CI artifacts live in the self-hosted CI artifact store; see ci-store.mjs.
  async artifacts(runId, options) {
    return list(runId, options);
  }
  async downloadFiles(runId, name, names) {
    const directory = await mkdtemp(join(tmpdir(), "lux-queue-artifact-"));
    try {
      await get(runId, name, directory, { select: names });
      const result = {};
      for (const name of names) {
        try {
          result[name] = JSON.parse(
            await readFile(join(directory, name), "utf8"),
          );
        } catch (error) {
          if (error.code !== "ENOENT") throw error;
        }
      }
      return result;
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  }
  async download(runId, name) {
    const files = await this.downloadFiles(runId, name, ["receipt.json"]);
    assert(files["receipt.json"], "The integration receipt is missing.");
    return files["receipt.json"];
  }
  async downloadRelease(runId, name) {
    const files = await this.downloadFiles(runId, name, [
      "release-receipt.json",
      "release-acceptance.json",
      "release-outcome.json",
    ]);
    return {
      receipt: files["release-receipt.json"],
      acceptance: files["release-acceptance.json"],
      outcome: files["release-outcome.json"],
    };
  }
  async cleanupRelease(entries) {
    for (const entry of entries) {
      if (entry.candidate.branch)
        await this.api(
          `/git/refs/heads/${entry.candidate.branch}`,
          "DELETE",
          undefined,
          true,
        );
      if (entry.devSha) {
        assert.match(entry.devSha, /^[a-f0-9]{40}$/);
        await this.api(
          `/git/refs/heads/lux-queue/batch/${entry.devSha}`,
          "DELETE",
          undefined,
          true,
        );
      }
    }
  }
  async resolveReleaseAlert(release) {
    if (release.alertId)
      await this.api(`/check-runs/${release.alertId}`, "PATCH", {
        status: "completed",
        conclusion: "success",
        output: {
          title: "Production release recovered",
          summary:
            "Matching deployment, billing, and cleanup evidence is saved in the queue state.",
        },
      });
  }
  async releaseAlert(release, message) {
    const output = {
      title: "Production release needs recovery",
      summary: `${message}\nRelease: https://github.com/${repository}/actions/runs/${release.owner}\nUse bun run queue:reconcile-release to recover saved evidence. Paid testing is never retried by this controller.`,
    };
    const check = {
      name: "Production release",
      head_sha: release.mainSha,
      status: "completed",
      conclusion: "failure",
      output,
    };
    if (release.alertId) {
      delete check.head_sha;
      await this.api(`/check-runs/${release.alertId}`, "PATCH", check);
    } else release.alertId = (await this.api("/check-runs", "POST", check)).id;
    console.error(`::error::${message}`);
  }
  async integration(entry) {
    const names = [
      `Integrate ${entry.candidate.sha} attempt ${entry.attempts || 1}`,
    ];
    if (!entry.attempts || entry.attempts === 1)
      names.push(`Integrate ${entry.candidate.sha}`);
    const response = entry.integrationRunId
      ? null
      : await this.api(
          "/actions/workflows/queue-integration.yml/runs?event=workflow_dispatch&per_page=50",
        );
    let run = entry.integrationRunId
      ? await this.api(`/actions/runs/${entry.integrationRunId}`)
      : response.workflow_runs.find(
          (r) =>
            names.includes(r.display_title) &&
            r.head_branch === "main" &&
            r.head_repository.full_name === repository,
        );
    // The end of a run starts this job, but GitHub's list can still show the run
    // as unfinished. Nothing else would start this job again.
    const ended = this.options.finishedRun;
    if (run && ended?.id === run.id && ended.run_attempt === run.run_attempt)
      run = ended;
    if (run) {
      assert(names.includes(run.display_title));
      assert.equal(run.head_branch, "main");
      assert.equal(run.head_repository.full_name, repository);
      assert.equal(run.event, "workflow_dispatch");
    }
    if (!run) return null;
    if (run.status !== "completed" || run.conclusion !== "success") {
      const result = {
        status: run.status,
        conclusion: run.conclusion,
        runId: run.id,
      };
      if (run.status === "completed") {
        const name = `queue-gate-${entry.candidate.sha}`;
        const artifacts = await this.artifacts(run.id);
        if (
          artifacts.some(
            (artifact) => artifact.name === name && !artifact.expired,
          )
        ) {
          const files = await this.downloadFiles(run.id, name, [
            "integration-failure.json",
          ]);
          const failure = files["integration-failure.json"];
          if (failure) {
            assert.equal(failure.sourceSha, entry.candidate.sha);
            assert.equal(failure.runId, String(run.id));
            assert.equal(failure.runAttempt, String(run.run_attempt));
            assert.equal(failure.queueAttempt, entry.attempts || 1);
            result.integrationFailure = failure;
          }
        }
      }
      return result;
    }
    const receipt = await this.download(
      run.id,
      `queue-receipt-${entry.candidate.sha}`,
    );
    assert.equal(receipt.queueAttempt || 1, entry.attempts || 1);
    assert.equal(receipt.runId, run.id);
    assert.equal(receipt.runAttempt, run.run_attempt);
    assert.equal(receipt.sha, entry.candidate.sha);
    assert.equal(receipt.tree, entry.candidate.tree);
    return {
      ...receipt,
      status: run.status,
      conclusion: run.conclusion,
      runId: run.id,
    };
  }
  async merge(entry) {
    assert.equal(await this.main(), entry.base, "The merge base changed.");
    let merged;
    for (let attempt = 1; ; attempt++) {
      try {
        merged = await this.api(`/pulls/${entry.number}/merge`, "PUT", {
          sha: entry.head,
          merge_method: "merge",
          commit_title: `Merge queued pull request #${entry.number}`,
        });
        break;
      } catch (error) {
        // After a server error, GitHub can refuse a merge it accepts moments
        // later. A pull request merges only once, so asking again is safe.
        const unsettled =
          error.uncertain || (attempt > 1 && error.status === 405);
        if (!unsettled || attempt === 4) throw error;
        await setTimeout(this.options.mergeRetryMs ?? 10000);
        const pr = await this.api(`/pulls/${entry.number}`);
        if (pr.merged) {
          merged = { merged: true, sha: pr.merge_commit_sha };
          break;
        }
        assert.equal(await this.main(), entry.base, "The merge base changed.");
      }
    }
    assert(merged.merged, "GitHub refused the guarded merge.");
    return { sha: merged.sha, tree: await this.tree(merged.sha) };
  }
  async status(entry, phase, message) {
    const name = "Queue integration";
    const check = {
      name,
      head_sha: entry.head,
      external_id: `${entry.number}:${entry.head}`,
      status: ["success", "failure", "verified", "merged"].includes(phase)
        ? "completed"
        : "in_progress",
      output: {
        title: message,
        summary: `State: ${phase}. Queue entry: #${entry.number} at ${entry.head}. Use bun run queue:status for the durable record.`,
      },
    };
    if (check.status === "completed")
      check.conclusion = phase === "failure" ? "failure" : "success";
    if (entry.checkId) {
      delete check.head_sha;
      await this.api(`/check-runs/${entry.checkId}`, "PATCH", check);
    } else entry.checkId = (await this.api("/check-runs", "POST", check)).id;
  }
}
