import { test } from "node:test";
import assert from "node:assert/strict";
import { reviewEvidence, listReviews, decideReview } from "../src/reviews.ts";
import { reviewLocation, reviewPath } from "../src/review-route.ts";

// URL failures: invalid paths/numbers, titles in links, and PRs outside page one or the queue.
test("review URLs identify repositories and PR numbers", () => {
  assert.deepEqual(reviewLocation("/reviews/gholtzap/hexmix/pull/2"), {
    repository: "gholtzap/hexmix",
    number: "2",
  });
  assert.deepEqual(reviewLocation("/reviews"), {});
  assert.deepEqual(reviewLocation("/reviews/owner/repo"), {
    repository: "owner/repo",
  });
  assert.equal(
    reviewPath("gholtzap/hexmix", "2"),
    "/reviews/gholtzap/hexmix/pull/2",
  );
  for (const path of [
    "/reviews/a/b/pull/0",
    "/reviews/a/b/pull/-1",
    "/reviews/a/b/pull/1.5",
    "/reviews/a/b/pull/9007199254740992",
    "/reviews/a/b/pull/title",
    "/reviews/a/b/pull/2/extra",
    "/reviews/a%2Fb/c/pull/2",
  ])
    assert.equal(reviewLocation(path), undefined);
});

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
    created_at: "2026-10-27T00:00:00Z",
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
});

test("reviews accept optional change areas and older recordings without a kind", () => {
  const parse = (kind: string | undefined, focus?: unknown) =>
    reviewEvidence(
      "```patch-review\n" +
        JSON.stringify({ ...evidence, kind, focus }) +
        "\n```",
      sha,
    );
  assert.equal(parse(undefined)?.kind, "video");
  for (const kind of ["image", "video"]) {
    assert.equal(parse(kind)?.kind, kind);
    assert.deepEqual(parse(kind, evidence.focus)?.focus, evidence.focus);
    assert.equal(parse(kind, { before: evidence.focus.before }), null);
    assert.equal(
      parse(kind, {
        ...evidence.focus,
        before: { ...evidence.focus.before, height: 100 },
      }),
      null,
    );
  }
});
test("review descriptions retain Markdown code blocks", async () => {
  const description = "Copy this CSS:\n\n```css\ncolor: red;\n```";
  const formatted = {
    ...evidence,
    summary: description,
    examples: [{ kind: "image", src: evidence.before, description }],
  };
  for (const newline of ["\n", "\r\n"]) {
    const f = fixture();
    f.pr.body =
      "```patch-review" +
      newline +
      JSON.stringify(formatted, null, 2).replaceAll("\n", newline) +
      newline +
      "```";
    assert.deepEqual(reviewEvidence(f.pr.body, sha), formatted);
    const feed = await listReviews(f.api, input);
    assert.deepEqual(feed.bugs[0]?.evidence, formatted);
  }
});
// Failures: non-finite/out-of-range times, empty labels, and unbounded marker lists.
test("video evidence retains bounded change markers and its focus region", () => {
  const parse = (moments: unknown) =>
    reviewEvidence(
      "```patch-review\n" +
        JSON.stringify({ ...evidence, kind: "video", moments }) +
        "\n```",
      sha,
    );
  assert.deepEqual(parse([{ time: 6.3, label: "Open Trash" }])?.moments, [
    { time: 6.3, label: "Open Trash" },
  ]);
  assert(parse([])?.focus);
  for (const moments of [
    [{ time: -1, label: "Trash" }],
    [{ time: 90000, label: "Trash" }],
    [{ time: 2, label: "" }],
    Array.from({ length: 9 }, () => ({ time: 1, label: "Trash" })),
  ])
    assert.equal(parse(moments), null);
});
test("review pages load oldest first and direct links keep chronological queue order", async () => {
  const f = fixture();
  const pulls = Array.from({ length: 205 }, (_, i) => ({
    ...f.pr,
    number: i + 1,
    created_at: new Date(Date.UTC(2026, 9, 1) + i * 1000).toISOString(),
  }));
  const queries: URLSearchParams[] = [];
  const api = async (path: string, method?: string, value?: any) => {
    if (path.includes("/pulls?")) {
      const query = new URL(path, "https://api.github.com").searchParams;
      queries.push(query);
      const ordered =
        query.get("sort") === "created" && query.get("direction") === "asc"
          ? pulls
          : [...pulls].reverse();
      const page = Number(query.get("page"));
      return ordered.slice((page - 1) * 100, page * 100);
    }
    if (path.endsWith("/pulls/205")) return pulls[204];
    return f.api(path, method, value);
  };
  const numbers = (feed: Awaited<ReturnType<typeof listReviews>>) =>
    feed.bugs.map((pr) => Number(pr.id));
  const first = await listReviews(api, input);
  assert.deepEqual(
    numbers(first),
    Array.from({ length: 100 }, (_, i) => i + 1),
  );
  assert.equal(first.hasMore, true);
  assert.deepEqual(
    numbers(await listReviews(api, { ...input, page: 2 })),
    Array.from({ length: 100 }, (_, i) => i + 101),
  );
  const last = await listReviews(api, { ...input, page: 3 });
  assert.deepEqual(numbers(last), [201, 202, 203, 204, 205]);
  assert.equal(last.hasMore, false);
  assert.deepEqual(numbers(await listReviews(api, { ...input, number: 205 })), [
    ...numbers(first),
    205,
  ]);
  assert(
    queries.every(
      (q) => q.get("sort") === "created" && q.get("direction") === "asc",
    ),
  );
  const dated = async (path: string, method?: string, value?: any) =>
    path.includes("/pulls?")
      ? [f.pr, { ...f.pr, number: 9, created_at: "2025-01-01T00:00:00Z" }]
      : f.api(path, method, value);
  assert.deepEqual(numbers(await listReviews(dated, input)), [9, 7]);
});
test("comparison queue excludes missing, invalid and stale evidence without changing GitHub PRs or pagination", async () => {
  const f = fixture();
  const excluded = [
    { ...f.pr, number: 8, body: "Code review only" },
    { ...f.pr, number: 9, body: "```patch-review\ninvalid\n```" },
    { ...f.pr, number: 10, head: { sha: "b".repeat(40) } },
    {
      ...f.pr,
      number: 11,
      body: body.replace(
        "https://example.com/before.png",
        "http://example.com/before.png",
      ),
    },
  ];
  const pulls = [f.pr, ...excluded];
  const api = async (path: string, method?: string, value?: any) =>
    path.includes("/pulls?") ? pulls : f.api(path, method, value);
  assert.deepEqual(
    (await listReviews(api, input)).bugs.map((pr) => pr.id),
    ["7"],
  );
  for (const pr of excluded) {
    const direct = async (path: string, method?: string, value?: any) =>
      path.includes("/pulls?")
        ? [f.pr]
        : path.endsWith(`/pulls/${pr.number}`)
          ? pr
          : f.api(path, method, value);
    assert.deepEqual(
      (await listReviews(direct, { ...input, number: pr.number })).bugs.map(
        (pr) => pr.id,
      ),
      ["7"],
    );
  }
  const fullPage = async (path: string, method?: string, value?: any) =>
    path.includes("/pulls?")
      ? Array.from({ length: 100 }, (_, i) => ({
          ...excluded[0],
          number: i + 100,
        }))
      : f.api(path, method, value);
  const empty = await listReviews(fullPage, input);
  assert.deepEqual(empty.bugs, []);
  assert.equal(empty.hasMore, true);
  assert(f.calls.every((call) => call.method === "GET"));
});
test("a direct review loads a PR outside the first page without changing pagination", async () => {
  const f = fixture();
  const api = async (path: string, method?: string, value?: any) =>
    path.includes("/pulls?")
      ? Array.from({ length: 100 }, (_, i) => ({ ...f.pr, number: i + 100 }))
      : f.api(path, method, value);
  const result = await listReviews(api, { ...input, number: 7 });
  assert(result.bugs.some((pr) => pr.id === "7"));
  assert.equal(result.hasMore, true);
  for (const change of [
    { state: "closed" },
    { base: { ref: "other", repo: { full_name: "owner/repo" } } },
    { base: { ref: "main", repo: { full_name: "other/repo" } } },
  ]) {
    Object.assign(f.pr, {
      state: "open",
      base: { ref: "main", repo: { full_name: "owner/repo" } },
    });
    Object.assign(f.pr, change);
    await assert.rejects(
      listReviews(api, { ...input, number: 7 }),
      /not in this review queue/,
    );
  }
  for (const number of [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1])
    await assert.rejects(listReviews(api, { ...input, number }));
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

test("unified patches keep both line numbers and reject incomplete comparisons", async () => {
  const { reviewPatch } = await import("../src/review-patch.ts");
  const file = {
    additions: 2,
    deletions: 1,
    patch:
      "@@ -0,0 +1 @@\n+first\n@@ -11,2 +12,2 @@ work\n context\n-before\n+after\n\\ No newline at end of file",
  };
  const rows = reviewPatch(file);
  assert.deepEqual(
    rows
      ?.filter((row) => typeof row !== "string")
      .map((row) => [row.was, row.now]),
    [
      [undefined, 1],
      [11, 12],
      [12, undefined],
      [undefined, 13],
    ],
  );
  assert.equal(
    reviewPatch({ ...file, patch: file.patch.split("\n+after")[0] }),
    undefined,
  );
  assert.equal(reviewPatch({ ...file, additions: 3 }), undefined);
  assert.equal(reviewPatch({ ...file, patch: undefined }), undefined);
});

test("file pages flag GitHub limits, missing patches and partial discussion", async () => {
  const { readChanges } = await import("../src/review-changes.ts");
  const pr = { ...fixture().pr, id: 70, changed_files: 3001 };
  const files = Array.from({ length: 20 }, (_, i) => ({
    filename: i + ".txt",
    status: "added",
    additions: 1,
    deletions: 0,
    patch: i ? "+ok" : "x".repeat(64001),
  }));
  const api = async (path: string) => {
    if (path.endsWith("/pulls/7")) return pr;
    if (path.includes("/files?")) return files;
    throw new Error("discussion unavailable");
  };
  const first = await readChanges(api, "/repos/owner/repo", pr, 1);
  assert(first.hasMore && first.thread?.incomplete);
  assert.equal(first.commits, undefined);
  assert.equal(first.files[0]?.patch, undefined);
  const last = await readChanges(api, "/repos/owner/repo", pr, 150);
  assert(last.limited && !last.hasMore);
  assert.equal(last.files.length, 20);
});

test("a line comment has one card and an approval needs no text", async () => {
  const { readChanges } = await import("../src/review-changes.ts");
  const pr = { ...fixture().pr, id: 70, changed_files: 1 };
  const api = async (path: string) => {
    if (path.endsWith("/pulls/7")) return pr;
    if (path.includes("/pulls/7/comments?"))
      return [{ user: null, body: "Check this", line: 1 }];
    if (path.includes("/reviews?"))
      return [
        { user: null, state: "COMMENTED", body: null },
        { user: null, state: "COMMENTED", body: "  " },
        {
          user: null,
          state: "COMMENTED",
          body: "<!-- lux-review:" + "a".repeat(64) + " -->",
        },
        { user: null, state: "COMMENTED", body: "Looks good" },
        { user: null, state: "APPROVED", body: null },
      ];
    return [];
  };
  const result = await readChanges(api, "/repos/owner/repo", pr, 1);
  assert.deepEqual(
    result.thread?.comments.map((note) => [note.state, note.body]),
    [
      [undefined, "Check this"],
      ["COMMENTED", "Looks good"],
      ["APPROVED", ""],
    ],
  );
});
