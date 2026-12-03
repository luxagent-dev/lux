import assert from "node:assert/strict";

// Snapshot -> waiting for CI -> failed, or merged -> held/releasing -> verified.
// GitHub's immutable batch PR and the existing queue own these states. A schedule
// admits at most one new snapshot; only an operator can request one bounded retry.
// Current       | Event       | Condition             | Next      | Effect
// idle/verified | schedule    | unchecked main/source | queued    | pin PR
// held/blocked  | cron/manual | new source, CI idle   | queued    | retain lease
// queued/live   | schedule    | same active batch     | unchanged | no new CI
// failed        | schedule    | unchanged source      | failed    | no retry
// failed        | schedule    | changed source        | queued    | pin new PR
// failed tests  | manual retry| unchanged source      | failed    | require fix
// failed/unknown| manual retry| first failure only    | queued    | one retry
// testing       | CI complete | success + exact tree  | merged    | guarded merge
// testing       | CI complete | failure/cancellation  | failed    | keep main
// merged        | release     | hold cleared + budget | releasing | deploy artifact
// releasing     | accepted    | billing + cleanup     | verified  | release slot
export function batchSource(pr) {
  const match = /^lux-queue\/batch\/([a-f0-9]{40})$/.exec(pr.headRef || "");
  return match && match[1] === pr.head ? pr.head : null;
}

export async function scheduleBatch(
  cloud,
  state,
  { retry = false, allowPendingRelease = false } = {},
) {
  // Scheduled or explicit held validation can proceed without displacing production.
  // CI stays serial, and Queue.advance still bounds the held merge backlog.
  if (state.release && !allowPendingRelease)
    return {
      state: "waiting",
      reason: "A production release owns the release slot.",
    };
  const batches = state.entries.filter((e) => e.devSha);
  if (
    batches.some(
      (e) =>
        ["queued", "testing", "merging"].includes(e.phase) ||
        (!allowPendingRelease && ["merged", "releasing"].includes(e.phase)),
    )
  )
    return {
      state: "waiting",
      reason: "A batch is waiting for validation or production.",
    };
  const mainSha = await cloud.main();
  const devSha = (await cloud.api("/git/ref/heads/dev")).object.sha;
  assert.match(devSha, /^[a-f0-9]{40}$/);
  const tree = await cloud.tree(devSha);
  const last = batches.at(-1);
  if (
    last &&
    (last.devSha === devSha ||
      (last.phase !== "failed" && last.candidate?.tree === tree) ||
      (await cloud.tree(last.devSha)) === tree) &&
    (last.phase !== "verified" || last.mainSha === mainSha)
  ) {
    if (["merged", "releasing"].includes(last.phase))
      return {
        state: "waiting",
        reason: "This snapshot is waiting for production.",
        devSha,
        tree,
      };
    if (retry && last.phase === "failed") {
      assert(
        (last.attempts || 1) < 2,
        "This batch has used its integration retry. Push a fix to dev.",
      );
      return { state: "retry", number: last.number, devSha: last.devSha };
    }
    return {
      state: last.phase === "verified" ? "unchanged" : "failed",
      devSha,
      tree,
      number: last.number,
    };
  }
  // Equal trees do not prove this main commit was validated. The verified
  // snapshot guard above prevents duplicate work after a checked merge.
  const open = await cloud.api("/pulls?state=open&base=main&per_page=100");
  assert(
    open.length < 100,
    "Too many open promotion requests for safe batch admission.",
  );
  const active = open.find(
    (pr) =>
      /^lux-queue\/batch\/[a-f0-9]{40}$/.test(pr.head.ref) &&
      !state.entries.some(
        (e) =>
          e.number === pr.number &&
          e.head === pr.head.sha &&
          ["failed", "release-failed"].includes(e.phase),
      ),
  );
  if (active) {
    await cloud.api(`/issues/${active.number}/labels`, "POST", {
      labels: ["queue:ready"],
    });
    return { state: "waiting", number: active.number, devSha: active.head.sha };
  }
  const branch = `lux-queue/batch/${devSha}`;
  const existing = await cloud.api(
    `/git/ref/heads/${branch}`,
    "GET",
    undefined,
    true,
  );
  if (existing)
    assert.equal(
      existing.object.sha,
      devSha,
      "The pinned batch branch changed.",
    );
  else
    await cloud.api("/git/refs", "POST", {
      ref: `refs/heads/${branch}`,
      sha: devSha,
    });
  const pr = await cloud.api("/pulls", "POST", {
    base: "main",
    head: branch,
    title: `Promote dev ${devSha.slice(0, 12)}`,
    body: `Validate and release the pinned dev commit ${devSha}.\n\nSource tree: ${tree}. Changes merged into dev after this snapshot wait for the next batch. The full integration suite must pass before main or production can advance.`,
  });
  // If the label request is interrupted, the open-PR path on the next schedule
  // re-admits the same pinned source instead of creating another branch or PR.
  await cloud.api(`/issues/${pr.number}/labels`, "POST", {
    labels: ["queue:ready"],
  });
  return {
    state: "submitted",
    number: pr.number,
    devSha,
    tree,
    mainSha,
    url: pr.html_url,
  };
}
