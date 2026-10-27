// Failure cases: stale heads or bases merge; failed checks pass; two writers
// overwrite state; repeated events merge twice; releases follow moving main;
// old releases replace new ones; failed cleanup admits more paid tests.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { Queue, emptyState } from "../scripts/queue-core.mjs";

test("two submitted changes pass integration, merge once, and share a pinned release", async () => {
  const state = emptyState();
  let main = "base",
    changed = false,
    merges = 0;
  const heads = new Map([
    [1, "head1"],
    [2, "head2"],
  ]);
  const checks = new Map<string, string>();
  const calls: string[] = [];
  const cloud = {
    main: async () => main,
    pull: async (number: number) => ({
      number,
      head: heads.get(number),
      draft: false,
      state: "open",
      base: "main",
      repository: "gholtzap/lux",
      files: ["web/example.tsx"],
    }),
    ready: async () => true,
    candidate: async (number: number, base: string, head: string) => ({
      sha: `candidate${number}`,
      tree: `tree${number}`,
      base,
      head,
    }),
    dispatch: async (entry: { candidate: { sha: string } }) => {
      calls.push(entry.candidate.sha);
    },
    integration: async (entry: { candidate: { sha: string } }) =>
      checks.get(entry.candidate.sha)
        ? {
            status: "completed",
            conclusion: checks.get(entry.candidate.sha),
            runId: 10 + calls.length,
            tree: entry.candidate.sha.replace("candidate", "tree"),
            sha: entry.candidate.sha,
          }
        : null,
    merge: async (entry: {
      number: number;
      head: string;
      base: string;
      candidate: { tree: string };
    }) => {
      assert.equal(entry.head, heads.get(entry.number));
      assert.equal(entry.base, main);
      merges++;
      main = `merged${entry.number}`;
      return { sha: main, tree: entry.candidate.tree };
    },
    status: async () => {},
    save: async () => {
      changed = true;
    },
  };
  const q = new Queue(cloud, state);
  await q.submit(1);
  await q.submit(2);
  await q.advance();
  assert.deepEqual(calls, ["candidate1"]);
  await q.advance();
  assert.deepEqual(calls, ["candidate1"]);
  checks.set("candidate1", "success");
  await q.advance();
  assert.equal(main, "merged1");
  assert.equal(merges, 1);
  await q.advance();
  assert.deepEqual(calls, ["candidate1", "candidate2"]);
  checks.set("candidate2", "success");
  await q.advance();
  assert.equal(main, "merged2");
  assert.equal(merges, 2);
  const release = await q.selectRelease("release-job-1");
  assert.equal(release?.mainSha, "merged2");
  assert.equal(release?.sha, "candidate2");
  assert.deepEqual(release?.prs, [1, 2]);
  main = "new-main";
  assert.equal((await q.selectRelease("release-job-1"))?.sha, "candidate2");
  assert.equal(await q.selectRelease("release-job-2"), null);
  await assert.rejects(q.finishRelease("release-job-2", true, true));
  await q.finishRelease("release-job-1", false, false);
  assert.equal(await q.selectRelease("release-job-2"), null);
  await q.finishRelease("release-job-1", true, true);
  assert(state.entries.every((e: { phase: string }) => e.phase === "verified"));
  assert.equal(await q.selectRelease("release-job-3"), null);
  assert(changed);
  await mkdir("test-results/queue", { recursive: true });
  await writeFile(
    "test-results/queue/receipt.json",
    JSON.stringify({ passed: true, merges, calls, release, state }, null, 2),
  );
});

test("integration failures, stale heads, stale bases, and changed merge trees stop admission", async () => {
  for (const failure of ["checks", "head", "base", "tree"]) {
    const state = emptyState();
    let head = "head",
      main = "base",
      merged = false;
    const cloud = {
      main: async () => main,
      pull: async (number: number) => ({
        number,
        head,
        draft: false,
        state: "open",
        base: "main",
        repository: "gholtzap/lux",
        files: ["src/billing.ts"],
      }),
      ready: async () => true,
      candidate: async (_n: number, base: string, h: string) => ({
        sha: "candidate",
        tree: "tree",
        base,
        head: h,
      }),
      dispatch: async () => {},
      integration: async () => ({
        status: "completed",
        conclusion: failure === "checks" ? "failure" : "success",
        runId: 1,
        tree: "tree",
        sha: "candidate",
      }),
      merge: async () => {
        merged = true;
        return { sha: "merged", tree: failure === "tree" ? "wrong" : "tree" };
      },
      status: async () => {},
      save: async () => {},
    };
    const q = new Queue(cloud, state);
    await q.submit(1);
    await q.advance();
    if (failure === "head") head = "changed";
    if (failure === "base") main = "changed";
    await q.advance();
    assert.equal(await q.selectRelease("release"), null);
    if (failure !== "tree") assert.equal(merged, false);
  }
});

test("sensitive changes have a separate release and submission is idempotent", async () => {
  const state = emptyState();
  const cloud = {
    pull: async (number: number) => ({
      number,
      head: "head",
      draft: false,
      state: "open",
      base: "main",
      repository: "gholtzap/lux",
      files: ["migrations/028_example.sql"],
    }),
    save: async () => {},
    status: async () => {},
  };
  const q = new Queue(cloud, state);
  await q.submit(1);
  await q.submit(1);
  assert.equal(state.entries.length, 1);
  assert.equal(state.entries[0]?.separateRelease, true);
});
