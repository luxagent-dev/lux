// Failures: the checks of a commit wait for its pull request, though the request
// names the commit; a merge goes through before the checks answered, or though
// they failed; a check that can't be read hides a changed pull request or
// missing access; a request that merges nothing reads checks.
import test from "node:test";
import assert from "node:assert/strict";
import { decideReview } from "../src/reviews.ts";
import { workTogether } from "./work-together.ts";

const sha = "a".repeat(40);
const evidence = {
  commit: sha,
  kind: "image",
  before: "https://example.com/before.png",
  after: "https://example.com/after.png",
  summary: "Keep the selected color",
  steps: ["Choose blue"],
};

test("a merge reads the commit's checks with its pull request", async () => {
  const answers = workTogether();
  let asked: string[] = [];
  let checks: () => object = () => ({
    total_count: 1,
    check_runs: [{ status: "completed", conclusion: "success" }],
  });
  const pr = {
    number: 7,
    created_at: "2026-10-27T00:00:00Z",
    title: "Keep the selected color",
    state: "open",
    draft: false,
    merged: false,
    body: "```patch-review\n" + JSON.stringify(evidence) + "\n```",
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
  const api = async (path: string, method = "GET"): Promise<unknown> => {
    const name = path.replace("/repos/owner/repo", "") || "/";
    if (method !== "GET") {
      assert.equal(answers.open, 0, "Something was still being asked.");
      asked.push(`${method} ${name}`);
      return name.endsWith("/merge") ? { merged: true, sha } : {};
    }
    asked.push(name.replace(sha, "SHA").replace("?per_page=100", ""));
    await answers.work();
    if (name === "/") return repo;
    if (name === "/pulls/7") return structuredClone(pr);
    if (name.includes("/check-runs")) return checks();
    if (name.includes("/status")) return { total_count: 0, state: "pending" };
    if (name.includes("/comments")) return [];
    assert.equal(name, "/user");
    return { login: "human" };
  };
  const decide = (data = {}) => {
    asked = [];
    return decideReview(api, {
      installationId: 42,
      repository: "owner/repo",
      number: 7,
      sha,
      action: "merge",
      requestId: "00000000-0000-4000-8000-000000000001",
      ...data,
    });
  };
  const merged = () => asked.includes("PUT /pulls/7/merge");
  answers.expect(4);
  assert.match((await decide()).message, /^Merged pull request #7/);
  assert.equal(answers.most, 4);
  assert.deepEqual(asked.toSorted(), [
    "/",
    "/commits/SHA/check-runs",
    "/commits/SHA/status",
    "/pulls/7",
    "PUT /pulls/7/merge",
  ]);

  checks = () => ({
    total_count: 1,
    check_runs: [{ status: "completed", conclusion: "failure" }],
  });
  await assert.rejects(decide(), /All commit checks must pass/);
  assert(!merged());

  const unread = new Error("GitHub is down.");
  checks = () => {
    throw unread;
  };
  await assert.rejects(decide(), unread);
  assert(!merged());
  // What is wrong with the pull request counts before unread checks.
  for (const [change, undo, message] of [
    [
      () => (pr.head.sha = "b".repeat(40)),
      () => (pr.head.sha = sha),
      /This pull request changed/,
    ],
    [() => (pr.draft = true), () => (pr.draft = false), /A ready PR/],
    [
      () => (repo.permissions.push = false),
      () => (repo.permissions.push = true),
      /needs write access/,
    ],
    [() => (pr.state = "closed"), () => (pr.state = "open"), /no longer open/],
  ] as const) {
    change();
    await assert.rejects(decide(), message);
    assert(!merged());
    undo();
  }
  // It was merged already, so its checks don't matter.
  pr.merged = true;
  pr.state = "closed";
  assert.match((await decide()).message, /^Merged pull request #7/);
  assert(!merged());
  Object.assign(pr, { merged: false, state: "open" });
  for (const more of [
    { action: "deny" },
    { action: "changes", feedback: "Keep blue" },
  ]) {
    await decide(more);
    assert(!asked.some((path) => path.includes("/commits/")));
  }
});
