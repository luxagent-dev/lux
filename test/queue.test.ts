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
      repository: "luxagent-dev/lux",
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
  const other = {
    number: 99,
    head: "head1",
    phase: "failed",
    queuedAt: "now",
    separateRelease: false,
  };
  state.entries.push(other);
  main = "new-main";
  assert.equal((await q.selectRelease("release-job-1"))?.sha, "candidate2");
  assert.equal(await q.selectRelease("release-job-2"), null);
  await assert.rejects(q.finishRelease("release-job-2", true, true));
  await q.finishRelease("release-job-1", false, false);
  assert.equal(await q.selectRelease("release-job-2"), null);
  await q.finishRelease("release-job-1", true, true);
  assert(
    state.entries
      .filter((e) => e.number !== 99)
      .every((e: { phase: string }) => e.phase === "verified"),
  );
  assert.equal(other.phase, "failed");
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
        repository: "luxagent-dev/lux",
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
      repository: "luxagent-dev/lux",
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

test("an uncertain merge response is reconciled without a second merge", async () => {
  const state = emptyState();
  let merged = false,
    calls = 0;
  const cloud = {
    main: async () => "base",
    pull: async (number: number) => ({
      number,
      head: "head",
      draft: false,
      state: merged ? "closed" : "open",
      base: "main",
      repository: "luxagent-dev/lux",
      files: [],
      merged,
      mergeSha: "merged",
    }),
    ready: async () => true,
    candidate: async () => ({
      sha: "candidate",
      tree: "tree",
      base: "base",
      head: "head",
    }),
    dispatch: async () => {},
    integration: async () => ({
      status: "completed",
      conclusion: "success",
      sha: "candidate",
      tree: "tree",
      runId: 1,
    }),
    merge: async () => {
      calls++;
      merged = true;
      throw Object.assign(Error("Unknown transport result"), {
        uncertain: true,
      });
    },
    tree: async () => "tree",
    save: async () => {},
    status: async () => {},
  };
  const q = new Queue(cloud, state);
  await q.submit(1);
  await q.advance();
  await q.advance();
  assert.equal(state.entries[0]?.phase, "merging");
  await q.advance();
  assert.equal(state.entries[0]?.phase, "merged");
  assert.equal(calls, 1);
});

test("operator retry is bounded and a finished release run cannot claim new work", async () => {
  const state = emptyState();
  const cloud = {
    pull: async (number: number) => ({
      number,
      head: "head",
      draft: false,
      state: "open",
      base: "main",
      repository: "luxagent-dev/lux",
      files: [],
    }),
    save: async () => {},
    status: async () => {},
  };
  const q = new Queue(cloud, state);
  const entry = await q.submit(1);
  entry.phase = "failed";
  entry.integrationFailure = {
    partitions: [{ suite: "unit", shard: 1, kind: "test-failure" }],
  };
  await assert.rejects(q.retry(1), /Fix the failing tests/);
  assert.equal(entry.phase, "failed");
  assert.equal(entry.attempts, undefined);
  delete entry.integrationFailure;
  await q.retry(1);
  assert.equal(entry.phase, "queued");
  entry.phase = "failed";
  await assert.rejects(q.retry(1));
  entry.phase = "verified";
  entry.release = {
    owner: "finished",
    sha: "a",
    mainSha: "b",
    tree: "t",
    integrationRunId: 1,
    prs: [1],
    heads: ["head"],
    selectedAt: "now",
  };
  assert.equal(await q.selectRelease("finished"), null);
});

test("an operator can release a failed lease only after cleanup is confirmed", async () => {
  const state = emptyState(),
    cloud = { save: async () => {}, status: async () => {} };
  const release = {
    owner: "failed-job",
    sha: "source",
    mainSha: "main",
    tree: "tree",
    integrationRunId: 1,
    prs: [1],
    heads: ["head"],
    selectedAt: "now",
    passed: false,
    cleanupComplete: false,
  };
  state.release = release;
  state.entries.push({
    number: 1,
    head: "head",
    phase: "releasing",
    queuedAt: "now",
    separateRelease: false,
  });
  const q = new Queue(cloud, state);
  await assert.rejects(q.abandonRelease());
  release.cleanupComplete = true;
  await q.abandonRelease();
  assert.equal(state.release, null);
  assert.equal(state.entries[0]?.phase, "release-failed");
  assert.equal(await q.selectRelease("failed-job"), null);
});

test("retrying an older entry cannot displace an active integration", async () => {
  const state = emptyState();
  state.entries.push(
    {
      number: 1,
      head: "one",
      phase: "failed",
      queuedAt: "now",
      separateRelease: false,
    },
    {
      number: 2,
      head: "two",
      phase: "testing",
      base: "base",
      candidate: { sha: "candidate", tree: "tree", base: "base", head: "two" },
      queuedAt: "now",
      separateRelease: false,
    },
  );
  const queue = new Queue(
    {
      save: async () => {},
      status: async () => {},
      pull: async (number: number) => ({
        head: number === 1 ? "one" : "two",
        state: "open",
        merged: false,
        draft: false,
      }),
      main: async () => "base",
      ready: async () => true,
      candidate: async () => {
        throw Error("A second integration was admitted");
      },
      integration: async () => ({ status: "in_progress" }),
    },
    state,
  );
  await queue.retry(1);
  await queue.advance();
  assert.equal(state.entries[0]!.phase, "queued");
  assert.equal(state.entries[1]!.phase, "testing");
});

// Held merges stay bounded and checked; combining releases is an explicit operator action.
test("a production hold permits checked merges within a bounded backlog", async () => {
  const state = emptyState();
  const merged = (number: number) => ({
    number,
    head: `head${number}`,
    phase: "merged",
    queuedAt: "now",
    separateRelease: true,
  });
  state.entries.push(...[1, 2, 3].map(merged), {
    ...merged(4),
    phase: "queued",
  });
  let starts = 0;
  const cloud = {
    save: async () => {},
    status: async () => {},
    pull: async () => ({ state: "open", head: "head4", draft: false }),
    main: async () => "base",
    ready: async () => true,
    candidate: async () => ({
      sha: "candidate",
      tree: "tree",
      base: "base",
      head: "head4",
    }),
    dispatch: async () => {
      starts++;
    },
  };
  const queue = new Queue(cloud, state);
  await queue.advance();
  assert.equal(starts, 0);
  await queue.advance({ held: true });
  assert.equal(starts, 1);
  assert.equal(state.entries.at(-1)!.phase, "testing");
  state.entries = [
    ...Array.from({ length: 50 }, (_, index) => merged(index + 1)),
    { ...merged(4), phase: "queued" },
  ];
  await queue.advance({ held: true });
  assert.equal(starts, 1);
});

test("one explicitly combined release pins every pending change to the last checked tree", async () => {
  const fixture = (count = 5) => {
    const state = emptyState();
    state.entries = Array.from({ length: count }, (_, index) => ({
      number: index + 1,
      head: `head${index}`,
      phase: "merged",
      queuedAt: "now",
      separateRelease: true,
      mainSha: `main${index}`,
      candidate: {
        sha: `candidate${index}`,
        tree: `tree${index}`,
        base: `main${index - 1}`,
        head: `head${index}`,
      },
      integrationRunId: index + 10,
    }));
    return new Queue({ save: async () => {} }, state);
  };
  assert.deepEqual((await fixture().selectRelease("normal"))!.prs, [1]);
  const queue = fixture();
  assert.equal(
    await queue.selectRelease("held", { held: true, batchAll: true }),
    null,
  );
  const release = await queue.selectRelease("combined", { batchAll: true });
  assert.deepEqual(release!.prs, [1, 2, 3, 4, 5]);
  assert.equal(release!.sha, "candidate4");
  assert.equal(release!.mainSha, "main4");
  assert.equal(release!.tree, "tree4");
  assert.equal(release!.integrationRunId, 14);
  assert.equal(
    (await queue.selectRelease("combined", { batchAll: true }))!.sha,
    "candidate4",
  );
  await assert.rejects(
    fixture(51).selectRelease("too-many", { batchAll: true }),
  );
});
