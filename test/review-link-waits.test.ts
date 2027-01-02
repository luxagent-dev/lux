// Failures: a link to one fix asks GitHub for the pull request twice, or only
// after the repository answered; its checks wait for the list of pull requests; a fix outside the first page is missing; a
// changed, closed or merged pull request opens as if it were waiting; a pull
// request Lux didn't publish opens, or a failed read hides that it isn't in the
// queue; the queue page asks for a single pull request.
import test from "node:test";
import assert from "node:assert/strict";
import { pageFixture } from "./page-fixture.ts";
import { listReviews } from "../src/reviews.ts";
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

test("a link to a fix reads its pull request once", async () => {
  const f = await pageFixture();
  const answers = workTogether();
  let asked: string[] = [],
    first = 0,
    checksBesideList = false;
  const list = { done: false };
  const listed = {
    number: 7,
    id: 700,
    created_at: "2026-10-27T00:00:00Z",
    title: "Keep the selected color",
    state: "open",
    draft: false,
    body: "```patch-review\n" + JSON.stringify(evidence) + "\n```",
    html_url: "https://github.com/owner/repo/pull/7",
    head: { sha, ref: "lux/fix" },
    base: { ref: "main", repo: { full_name: "owner/repo" } },
    user: { login: "lux" },
  };
  let pull: object = {},
    inList = true,
    repository: () => object = () => ({
      default_branch: "main",
      permissions: { push: true },
      allow_squash_merge: true,
    });
  const api = async (path: string, method = "GET"): Promise<unknown> => {
    assert.equal(method, "GET");
    const name = path.replace("/repos/owner/repo", "") || "/";
    // How many were open together before anything else was asked.
    if (asked.length === 2) first = answers.most;
    const short = name.replace(/\?.*/, "").replace(sha, "SHA");
    asked.push(short);
    // The checks of a linked fix are read beside the list, not after it.
    if (short.endsWith("/check-runs")) checksBesideList = !list.done;
    await answers.work();
    if (short === "/pulls") list.done = true;
    if (name === "/") return repository();
    if (name.startsWith("/pulls?"))
      return structuredClone([
        ...(inList ? [listed] : []),
        { ...listed, id: 800, number: 8 },
      ]);
    if (name.startsWith("/pulls/"))
      return structuredClone({
        ...listed,
        number: Number(name.slice(7)),
        id: Number(name.slice(7)) * 100,
        mergeable: true,
        mergeable_state: "clean",
        additions: 4,
        deletions: 2,
        changed_files: 1,
        ...pull,
      });
    if (name.includes("/check-runs"))
      return {
        total_count: 1,
        check_runs: [{ status: "completed", conclusion: "success" }],
      };
    if (name.includes("/status")) return { total_count: 0, state: "pending" };
    assert.equal(name, "/user");
    return { login: "human" };
  };
  const look = async (more = {}) => {
    asked = [];
    list.done = false;
    const feed = await listReviews(
      api,
      { installationId: 42, repository: "owner/repo", ...more },
      f.store,
    );
    return feed;
  };
  const reads = () => asked.filter((name) => name.startsWith("/pulls/"));
  try {
    const projectId = await f.save("project", { name: "Shop" });
    const findingId = await f.save("finding", {
      projectId,
      runId: await f.save("run", { state: "completed" }),
      status: "confirmed",
      severity: "high",
    });
    const run = await f.save("run", {
      state: "completed",
      repair: { findingId, repository: "owner/repo", revision: 1 },
      repairResult: { number: 7, commit: sha },
    });
    await f.store.recordPublication(await f.store.get("run", run), 700);

    for (inList of [true, false]) {
      answers.expect(2);
      const { bugs } = await look({ number: 7 });
      assert.deepEqual(asked.slice(0, 2).toSorted(), ["/", "/pulls/7"]);
      assert.equal(first, 2);
      assert.equal(asked[2], "/pulls");
      assert.deepEqual(reads(), ["/pulls/7"]);
      assert.equal(checksBesideList, true);
      assert.deepEqual(
        bugs.map(({ id, additions }) => [id, additions]),
        [["7", 4]],
      );
    }
    inList = true;
    assert.equal((await look()).bugs.length, 1);
    assert.deepEqual(reads(), []);

    const refused = {
      status: 404,
      message: "This pull request is not in this review queue.",
    };
    const changed = { status: 409, message: /This pull request changed/ };
    const moved = { head: { sha: "b".repeat(40), ref: "lux/fix" } };
    const merged = { state: "closed", merged: true };
    const elsewhere = {
      base: { ref: "other", repo: { full_name: "owner/repo" } },
    };
    // The list was read before the pull request changed.
    for (pull of [moved, merged, elsewhere, { id: 701 }])
      await assert.rejects(look({ number: 7 }), changed);
    inList = false;
    pull = moved;
    assert.equal((await look({ number: 7 })).stale?.findingId, findingId);
    pull = merged;
    assert.deepEqual((await look({ number: 7 })).closed, {
      id: "7",
      merged: true,
      findingId,
    });
    for (pull of [elsewhere, { id: 701 }])
      await assert.rejects(look({ number: 7 }), refused);

    // A failed read counts only for a fix that needs it.
    pull = { number: "broken" };
    inList = true;
    await assert.rejects(look({ number: 8 }), refused);
    await assert.rejects(look({ number: 7 }), { name: "ZodError" });
    inList = false;
    await assert.rejects(look({ number: 7 }), { name: "ZodError" });

    // The repository is the first thing that can be wrong.
    const lost = new Error("No access to the repository.");
    repository = () => {
      throw lost;
    };
    await assert.rejects(look({ number: 7 }), lost);
  } finally {
    await f.close();
  }
});
