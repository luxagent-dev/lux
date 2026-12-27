// Failures: moving dev changes a pinned release; cron repeats a failed tree;
// a concurrent or held release admits another batch; crashes duplicate PRs;
// a forged branch reaches main; old pending PRs release without a tested batch.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { scheduleBatch, batchSource } from "../scripts/batch-release.mjs";
import { Queue, emptyState } from "../scripts/queue-core.mjs";

const sha = (n: string) => n.repeat(40);
function fixture() {
  const state: any = emptyState();
  let dev = sha("b"),
    main = sha("a");
  const trees = new Map([
    [main, sha("1")],
    [dev, sha("2")],
  ]);
  const refs = new Map<string, string>();
  const pulls: any[] = [],
    calls: any[] = [];
  let compare: any = { status: "ahead", commits: [], total_commits: 0 };
  const cloud: any = {
    main: async () => main,
    tree: async (id: string) => trees.get(id),
    api: async (path: string, method = "GET", body?: any) => {
      calls.push({ path, method, body });
      if (path === "/git/ref/heads/dev") return { object: { sha: dev } };
      if (path.startsWith("/compare/")) {
        if (compare instanceof Error) throw compare;
        return compare;
      }
      if (path.startsWith("/pulls?")) return pulls;
      if (path.startsWith("/git/ref/heads/")) {
        const ref = refs.get(path.slice("/git/ref/heads/".length));
        return ref ? { object: { sha: ref } } : null;
      }
      if (path === "/git/refs") {
        refs.set(body.ref.slice("refs/heads/".length), body.sha);
        return {};
      }
      if (path === "/pulls" && method === "POST") {
        const pr = {
          number: 10 + pulls.length,
          head: {
            ref: body.head,
            sha: refs.get(body.head),
            repo: { full_name: "luxagent-dev/lux" },
          },
          base: { ref: body.base },
          state: "open",
          draft: false,
          html_url: "https://github.com/luxagent-dev/lux/pull/10",
        };
        pulls.push(pr);
        return pr;
      }
      if (path.endsWith("/labels")) return {};
      throw Error(`Unexpected ${method} ${path}`);
    },
  };
  return {
    state,
    cloud,
    calls,
    pulls,
    refs,
    moveDev: (id: string, tree = sha("3")) => {
      dev = id;
      trees.set(id, tree);
    },
    sameTree: () => trees.set(dev, trees.get(main)!),
    setCompare: (value: any) => (compare = value),
    dev: () => dev,
  };
}

test("scheduled admission pins dev once and a repeated schedule creates no extra work", async () => {
  const f = fixture();
  const first = await scheduleBatch(f.cloud, f.state);
  assert.equal(first.state, "submitted");
  assert.equal(first.devSha, sha("b"));
  const pinned = f.pulls[0].head.ref;
  assert.equal(f.refs.get(pinned), sha("b"));
  f.moveDev(sha("c"));
  const second = await scheduleBatch(f.cloud, f.state);
  assert.equal(second.state, "waiting");
  assert.equal(f.pulls.length, 1);
  assert.equal(f.refs.get(pinned), sha("b"));
  await mkdir("test-results/queue", { recursive: true });
  await writeFile(
    "test-results/queue/batch-admission.json",
    JSON.stringify(
      {
        command: "node --test test/batch-release.test.ts",
        pinned: first,
        laterSchedule: second,
        calls: f.calls,
        passed: true,
      },
      null,
      2,
    ),
  );
});

test("ineligible open pull requests do not get labeled or delay scheduling", async () => {
  const f = fixture();
  const batch = {
    state: "open",
    draft: false,
    base: { ref: "main" },
    head: {
      ref: `lux-queue/batch/${sha("b")}`,
      sha: sha("b"),
      repo: { full_name: "luxagent-dev/lux" },
    },
  };
  f.pulls.push(
    {
      ...batch,
      number: 1,
      head: { ...batch.head, repo: { full_name: "other/lux" } },
    },
    { ...batch, number: 2, draft: true },
    { ...batch, number: 3, head: { ...batch.head, sha: sha("c") } },
    { ...batch, number: 4, head: { ...batch.head, repo: null } },
  );
  const selected = await scheduleBatch(f.cloud, f.state);
  assert.equal(selected.state, "submitted");
  assert.deepEqual(
    f.calls
      .filter((call) => call.path.endsWith("/labels"))
      .map((call) => call.path),
    [`/issues/${selected.number}/labels`],
  );
});

test("unchanged sources and an owned release do not start CI", async () => {
  for (const mode of ["unchanged", "release-owned", "pending-batch"]) {
    const f = fixture();
    if (mode === "unchanged") {
      f.sameTree();
      f.state.entries.push({
        number: 9,
        devSha: sha("9"),
        phase: "verified",
        candidate: { tree: sha("1") },
        integrationRunId: 1,
        mainSha: sha("a"),
      });
    }
    if (mode === "release-owned") f.state.release = { owner: "other" };
    if (mode === "pending-batch")
      f.state.entries.push({ devSha: sha("9"), phase: "merged" });
    const result = await scheduleBatch(f.cloud, f.state);
    assert(["unchanged", "waiting"].includes(result.state));
    assert(!f.calls.some((c) => c.method === "POST"));
  }
});

// A direct merge can make main and dev identical without a checked snapshot.
// Matching content must not suppress the first real validation; repeated
// schedules and already verified content must still avoid duplicate work.
test("matching main content without a verified snapshot is validated once", async () => {
  for (const previous of [false, true]) {
    const f = fixture();
    f.sameTree();
    // A prior verified tree still does not cover an unrecorded main commit.
    if (previous)
      f.state.entries.push({
        number: 9,
        devSha: sha("9"),
        phase: "verified",
        candidate: { tree: sha("1") },
        integrationRunId: 1,
        mainSha: sha("8"),
      });
    const submitted = await scheduleBatch(f.cloud, f.state);
    assert.equal(submitted.state, "submitted");
    assert.equal(f.pulls.length, 1);
    const waiting = await scheduleBatch(f.cloud, f.state);
    assert.equal(waiting.state, "waiting");
    assert.equal(f.pulls.length, 1);
    f.state.entries.push({
      number: submitted.number,
      devSha: submitted.devSha,
      mainSha: submitted.mainSha,
      phase: "verified",
      candidate: { tree: sha("1") },
      integrationRunId: 1,
    });
    f.calls.length = 0;
    assert.equal((await scheduleBatch(f.cloud, f.state)).state, "unchanged");
    assert(!f.calls.some((call) => call.method === "POST"));
    await mkdir("test-results/queue", { recursive: true });
    await writeFile(
      `test-results/queue/direct-merge-recovery-${previous ? "previous-main" : "new-source"}.json`,
      JSON.stringify(
        { passed: true, submitted, waiting, duplicatePulls: 0 },
        null,
        2,
      ) + "\n",
    );
  }
});

test("failed source trees require an explicit bounded retry", async () => {
  const f = fixture();
  f.state.entries.push({
    number: 10,
    devSha: sha("b"),
    head: sha("b"),
    phase: "failed",
    attempts: 1,
    candidate: { tree: sha("2") },
  });
  assert.equal((await scheduleBatch(f.cloud, f.state)).state, "failed");
  f.moveDev(sha("c"), sha("2"));
  assert.equal((await scheduleBatch(f.cloud, f.state)).state, "failed");
  const retry = await scheduleBatch(f.cloud, f.state, { retry: true });
  assert.equal(retry.state, "retry");
  assert.equal(retry.number, 10);
  f.state.entries[0].attempts = 2;
  await assert.rejects(
    scheduleBatch(f.cloud, f.state, { retry: true }),
    /retry/,
  );
});

// A failed merge tree is not the pinned source: syncing main must admit a
// new source, while an unchanged source must retain its bounded retry policy.
test("a corrected dev source is admitted when it matches a failed merge tree", async () => {
  const f = fixture();
  f.state.entries.push({
    number: 9,
    devSha: sha("b"),
    head: sha("b"),
    phase: "failed",
    attempts: 2,
    candidate: { tree: sha("3") },
  });
  f.moveDev(sha("c"), sha("3"));
  const result = await scheduleBatch(f.cloud, f.state);
  assert.equal(result.state, "submitted");
  assert.equal(result.devSha, sha("c"));
  assert.equal(f.pulls[0].head.sha, sha("c"));
  assert.equal(f.state.entries[0].attempts, 2);
});

test("admission resumes after branch creation and refuses a changed pinned branch", async () => {
  const f = fixture(),
    branch = `lux-queue/batch/${sha("b")}`;
  f.refs.set(branch, sha("b"));
  assert.equal((await scheduleBatch(f.cloud, f.state)).state, "submitted");
  assert.equal(f.calls.filter((c) => c.path === "/git/refs").length, 0);
  const bad = fixture();
  bad.refs.set(branch, sha("c"));
  await assert.rejects(scheduleBatch(bad.cloud, bad.state), /pinned/);
});

test("only immutable same-repository batch sources enter the production queue", async () => {
  assert.equal(
    batchSource({ head: sha("b"), headRef: `lux-queue/batch/${sha("b")}` }),
    sha("b"),
  );
  assert.equal(
    batchSource({ head: sha("c"), headRef: `lux-queue/batch/${sha("b")}` }),
    null,
  );
  const state = emptyState();
  const cloud = {
    pull: async () => ({
      head: sha("c"),
      headRef: "feature",
      state: "open",
      draft: false,
      base: "main",
      repository: "luxagent-dev/lux",
      files: [],
    }),
    save: async () => {},
    status: async () => {},
  };
  await assert.rejects(
    new Queue(cloud, state, { batchOnly: true }).submit(10),
    /scheduled|batch/,
  );
  assert.equal(state.entries.length, 0);
});

test("production selection waits for a checked batch and selects its artifact", async () => {
  const state: any = emptyState();
  state.entries.push({
    number: 1,
    head: "old",
    phase: "merged",
    candidate: { sha: "old", tree: "old-tree" },
    mainSha: "old-main",
    integrationRunId: 1,
  });
  const q = new Queue({ save: async () => {} }, state, {
    batchOnly: true,
    acceptanceAllowanceCents: "100",
  });
  assert.equal(await q.selectRelease("owner"), null);
  state.entries.push({
    number: 2,
    head: "batch",
    devSha: "batch",
    phase: "merged",
    candidate: { sha: "checked", tree: "checked-tree" },
    mainSha: "checked-main",
    integrationRunId: 2,
  });
  assert.equal(await q.selectRelease("owner", { held: true }), null);
  const release = await q.selectRelease("owner");
  assert.equal(release!.sha, "checked");
  assert.deepEqual(release!.prs, [2]);
  assert.equal(state.entries[0].phase, "merged");
});

test("deployment-only selection pins the mode with no paid reservation across retries", async () => {
  const state: any = emptyState();
  state.entries.push({
    number: 1,
    head: "batch",
    devSha: "batch",
    phase: "merged",
    candidate: { sha: "checked", tree: "tree" },
    mainSha: "main",
    integrationRunId: 2,
  });
  const cloud = { save: async () => {} };
  const queue = new Queue(cloud, state, {
    batchOnly: true,
    liveAcceptance: false,
  });
  const release = await queue.selectRelease("owner");
  assert.equal(release?.liveAcceptance, false);
  assert.equal(release?.acceptanceReservedMicros, 0);
  assert.equal(
    await new Queue(cloud, state, {
      batchOnly: true,
      liveAcceptance: true,
    }).selectRelease("owner"),
    release,
  );
});

test("an unexpected integration tree fails before CI is dispatched", async () => {
  const state: any = emptyState();
  let dispatched = false;
  const cloud = {
    pull: async () => ({
      head: sha("b"),
      headRef: `lux-queue/batch/${sha("b")}`,
      state: "open",
      draft: false,
      base: "main",
      repository: "luxagent-dev/lux",
      files: [],
    }),
    main: async () => sha("a"),
    ready: async () => true,
    tree: async () => sha("2"),
    candidate: async () => ({ sha: sha("c"), tree: "wrong" }),
    dispatch: async () => {
      dispatched = true;
    },
    save: async () => {},
    status: async () => {},
  };
  const queue = new Queue(cloud, state, { batchOnly: true });
  const entry = await queue.submit(10);
  assert.equal(entry.devSha, sha("b"));
  await queue.advance();
  assert.equal(entry.phase, "failed");
  assert.equal(dispatched, false);
});

// Failures: the release PR names only a commit hash; non-PR merges or repeats
// appear as pull requests; a truncated comparison silently hides pull requests;
// a failed lookup blocks the release over its description.
test("a release pull request lists the pull requests it ships", async () => {
  const merge = (n: number, title: string) => ({
    commit: {
      message: `Merge pull request #${n} from gholtzap/b${n}\n\n${title}`,
    },
  });
  const f = fixture();
  f.setCompare({
    status: "ahead",
    total_commits: 300,
    commits: [
      { commit: { message: "Fix a typo" } },
      { commit: { message: "Merge dev into agent split view" } },
      merge(958, "Keep the agents list beside an open agent on wide screens"),
      merge(961, "Find open reservations without reading every job"),
      merge(958, "Keep the agents list beside an open agent on wide screens"),
    ],
  });
  await scheduleBatch(f.cloud, f.state);
  const sent = f.calls.find((c) => c.path === "/pulls" && c.method === "POST");
  assert.equal(sent.body.title, `Release 2 pull requests from dev`);
  assert.match(
    sent.body.body,
    /- #958 Keep the agents list beside an open agent on wide screens\n- #961 Find open reservations without reading every job/,
  );
  assert.equal(sent.body.body.match(/#958/g).length, 1);
  assert.match(sent.body.body, /GitHub listed 5 of 300 commits/);
  assert.match(sent.body.body, new RegExp(sha("b")));

  const failed = fixture();
  failed.setCompare(new Error("GitHub 502"));
  const result = await scheduleBatch(failed.cloud, failed.state);
  assert.equal(result.state, "submitted");
  const fallback = failed.calls.find(
    (c) => c.path === "/pulls" && c.method === "POST",
  );
  assert.equal(fallback.body.title, `Release dev ${sha("b").slice(0, 12)}`);
  assert.match(fallback.body.body, /couldn't list the pull requests/);
});
