import { test } from "node:test";
import assert from "node:assert/strict";
import { reviewEvidence, listReviews, decideReview } from "../src/reviews.ts";

// Failures: stale evidence, unsafe URLs, wrong repository/base/head, draft merges,
// missing/pending/failed/paginated checks, repeated comments, and changed retries.
const sha = "a".repeat(40);
const input = { installationId: 42, repository: "owner/repo" };
const evidence = {
  commit: sha,
  kind: "image",
  before: "https://example.com/before.png",
  after: "https://example.com/after.png",
  summary: "Keep the selected color",
  steps: ["Choose blue"],
  focus: {
    before: { x: 1, y: 1, width: 20, height: 20 },
    after: { x: 1, y: 1, width: 20, height: 20 },
  },
};
const body = "```patch-review\n" + JSON.stringify(evidence) + "\n```";
function fixture() {
  const calls: { path: string; method: string; body: any }[] = [];
  const pr = {
    number: 7,
    title: "Keep the selected color",
    state: "open",
    draft: false,
    body,
    html_url: "https://github.com/owner/repo/pull/7",
    head: { sha },
    base: { ref: "main", repo: { full_name: "owner/repo" } },
    user: { login: "lux" },
  };
  const repo = {
    default_branch: "main",
    permissions: { push: true },
    allow_squash_merge: true,
  };
  const checks = {
    total_count: 1,
    check_runs: [{ status: "completed", conclusion: "success" }],
  };
  const status = { total_count: 0, state: "pending" };
  const comments: any[] = [];
  const api = async (
    path: string,
    method = "GET",
    value?: any,
  ): Promise<any> => {
    calls.push({ path, method, body: value });
    if (path === "/user") return { login: "human" };
    if (path.endsWith("/check-runs?per_page=100")) return checks;
    if (path.endsWith("/status?per_page=100")) return status;
    if (path.endsWith("/comments?per_page=100")) return comments;
    if (path.endsWith("/comments") && method === "POST") {
      comments.push({ body: value.body, user: { login: "human" } });
      return {};
    }
    if (path.endsWith("/merge")) return { merged: true };
    if (path.includes("/pulls?")) return [pr];
    if (path.endsWith("/pulls/7")) return pr;
    if (path === "/repos/owner/repo") return repo;
    throw new Error("Unexpected GitHub path: " + path);
  };
  return { api, pr, repo, checks, status, calls, comments };
}
test("review evidence is bound to the current commit and rejects unsafe media", () => {
  assert(reviewEvidence(body, sha));
  assert.equal(reviewEvidence(body, "b".repeat(40)), null);
  for (const before of [
    "javascript:alert(1)",
    "http://example.com/x",
    "https://user:pass@example.com/x",
  ])
    assert.equal(
      reviewEvidence(
        "```patch-review\n" + JSON.stringify({ ...evidence, before }) + "\n```",
        sha,
      ),
      null,
    );
  assert.equal(
    reviewEvidence(
      "```patch-review\n" +
        JSON.stringify({ ...evidence, focus: undefined }) +
        "\n```",
      sha,
    ),
    null,
  );
});
test("list reviews returns the selected repository and its actual default branch", async () => {
  const f = fixture();
  const result = await listReviews(f.api, input);
  assert.equal(result.repository, "owner/repo");
  assert.equal(result.targetBranch, "main");
  assert.equal(result.bugs[0]?.sha, sha);
  assert(result.bugs[0]?.evidence);
});
test("merge checks the exact reviewed commit and does not bypass GitHub rules", async () => {
  const f = fixture();
  const decision = {
    ...input,
    number: 7,
    sha,
    action: "merge" as const,
    requestId: "00000000-0000-4000-8000-000000000001",
  };
  await decideReview(f.api, decision);
  assert.deepEqual(f.calls.find((c) => c.path.endsWith("/merge"))?.body, {
    sha,
    merge_method: "squash",
  });
  for (const change of [
    () => {
      f.pr.head.sha = "b".repeat(40);
    },
    () => {
      f.pr.draft = true;
    },
    () => {
      f.repo.permissions.push = false;
    },
    () => {
      f.pr.base.ref = "other";
    },
    () => {
      f.checks.total_count = 101;
    },
    () => {
      f.checks.check_runs[0]!.status = "queued";
    },
  ]) {
    const g = fixture();
    Object.assign(f, g);
    change();
    await assert.rejects(() => decideReview(f.api, decision));
    assert(!f.calls.some((c) => c.path.endsWith("/merge")));
  }
});
test("request changes retries once and rejects changed feedback for the same receipt", async () => {
  const f = fixture();
  const decision = {
    ...input,
    number: 7,
    sha,
    action: "changes" as const,
    feedback: "Keep blue selected",
    requestId: "00000000-0000-4000-8000-000000000002",
  };
  await decideReview(f.api, decision);
  await decideReview(f.api, decision);
  assert.equal(f.comments.length, 1);
  assert.match(f.comments[0].body, /Changes requested for commit a{40}/);
  await assert.rejects(() =>
    decideReview(f.api, { ...decision, feedback: "Different request" }),
  );
});
test("private evidence only reads exact-commit media from the selected repository", async () => {
  const { reviewMediaPath } = await import("../src/reviews.ts");
  assert.equal(
    reviewMediaPath(
      `https://raw.githubusercontent.com/owner/repo/${sha}/recordings/lux/before.mp4`,
      "owner/repo",
      sha,
    ),
    "recordings/lux/before.mp4",
  );
  for (const src of [
    `https://evil.example/owner/repo/${sha}/before.mp4`,
    `https://raw.githubusercontent.com/other/repo/${sha}/before.mp4`,
    `https://raw.githubusercontent.com/owner/repo/${"b".repeat(40)}/before.mp4`,
    `https://raw.githubusercontent.com/owner/repo/${sha}/file.html`,
  ])
    assert.throws(() => reviewMediaPath(src, "owner/repo", sha));
});

test("repair feedback removes the review receipt and keeps the full user limit", async () => {
  const { reviewFeedback } = await import("../src/review-inputs.ts");
  const text = "x".repeat(2000),
    prefix = `Changes requested for commit ${sha}:\n\n`;
  assert.equal(
    reviewFeedback(
      prefix + text + "\n\n<!-- lux-review:" + "b".repeat(64) + " -->",
      sha,
    ),
    text,
  );
  assert.equal(reviewFeedback(prefix + text, sha), text);
  assert.equal(reviewFeedback(prefix + text + "x", sha), null);
  assert.equal(reviewFeedback(prefix + text, "c".repeat(40)), null);
});

test("GitHub merge refusals explain the branch and access rules", async () => {
  const { githubClient } = await import("../src/github-deployments.ts");
  const original = globalThis.fetch;
  globalThis.fetch = async () => new Response("{}", { status: 405 });
  try {
    await assert.rejects(
      () =>
        githubClient("fixture")("/repos/owner/repo/pulls/7/merge", "PUT", {
          sha,
        }),
      /GitHub blocked the merge/,
    );
  } finally {
    globalThis.fetch = original;
  }
});
