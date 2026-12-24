// Release queue branches are temporary. Each one is kept while something can
// still use it, and removed by the next verified release after that.
//
//   attempt                              | its branches
//   waiting, testing, merging, releasing | keep: the attempt is running
//   merged, not released                 | keep: a release can still select it
//   pull request open                    | keep: deleting the branch closes the
//                                        |   pull request and ends its retry
//   failed, nothing verified since       | keep: it's still being diagnosed
//   failed, a later release is verified  | remove
//   verified                             | remove
//   not recorded or not recognized       | keep
//
// The queue state records every attempt's commit, run, and error, so removing a
// branch loses no history.
const batchBranch = /^lux-queue\/batch\/([a-f0-9]{40})$/;
const candidateBranch =
  /^lux-queue\/candidate\/(\d+)-([a-f0-9]{12})-[a-f0-9]{12}$/;

function attempts(entries, branch) {
  const batch = batchBranch.exec(branch);
  if (batch) return entries.filter((entry) => entry.devSha === batch[1]);
  // A retried attempt can leave a candidate for each base it was tested on, so
  // match the pull request and head instead of the one recorded branch.
  const candidate = candidateBranch.exec(branch);
  if (candidate)
    return entries.filter(
      (entry) =>
        entry.number === Number(candidate[1]) &&
        entry.head.startsWith(candidate[2]),
    );
  return [];
}

export function planBranchSweep(state, branches, openPulls) {
  // Entries are appended in the order the queue admitted them.
  const latest = state.entries.findLastIndex((e) => e.phase === "verified");
  const verified = state.entries[latest]?.release;
  const openNumbers = new Set(openPulls.map((pull) => pull.number));
  const openRefs = new Set(
    openPulls.flatMap((pull) => [pull.head.ref, pull.base.ref]),
  );
  const keepReason = (entry) => {
    if (openNumbers.has(entry.number)) return "Its pull request is open.";
    if (entry.phase === "verified") return null;
    if (!["failed", "release-failed"].includes(entry.phase))
      return `The attempt is ${entry.phase}.`;
    // An older release can be retried and fail again after a newer one passed.
    const failedSince =
      Date.parse(entry.release?.abandonedAt) > Date.parse(verified?.selectedAt);
    if (state.entries.indexOf(entry) > latest || failedSince)
      return "No later release is verified.";
    return null;
  };
  const plan = { remove: [], keep: [] };
  for (const { branch, sha } of branches) {
    const matches = attempts(state.entries, branch);
    const reason = !matches.length
      ? "The queue has no record of it."
      : openRefs.has(branch)
        ? "Its pull request is open."
        : matches.map(keepReason).find(Boolean);
    if (reason) plan.keep.push({ branch, sha, reason });
    else plan.remove.push({ branch, sha });
  }
  return plan;
}

export async function readBranchSweep(cloud, state) {
  // GitHub returns every matching branch in one response and ignores paging.
  const refs = await cloud.api("/git/matching-refs/heads/lux-queue/");
  const openPulls = [];
  for (let page = 1; ; page++) {
    const pulls = await cloud.api(
      `/pulls?state=open&per_page=100&page=${page}`,
    );
    openPulls.push(...pulls);
    if (pulls.length < 100) break;
  }
  return planBranchSweep(
    state,
    refs.map(({ ref, object }) => ({
      branch: ref.replace("refs/heads/", ""),
      sha: object.sha,
    })),
    openPulls,
  );
}

// Run this only while holding the lux-queue-control lock, after the state is
// saved. Limits keep it well inside the job's time; the next verified release
// continues where this one stopped. It never throws: a finished release must
// not fail because a leftover branch couldn't be removed.
export async function sweepBranches(
  cloud,
  state,
  { enabled = false, limit = 50, budgetMs = 60_000 } = {},
) {
  const started = Date.now();
  try {
    const { remove, keep } = await readBranchSweep(cloud, state);
    const report = { enabled, kept: keep.length };
    if (!enabled) Object.assign(report, { remove });
    else {
      const deleted = [];
      const failed = [];
      for (const item of remove.slice(0, limit)) {
        if (failed.length === 3 || Date.now() - started > budgetMs) break;
        try {
          await cloud.api(
            `/git/refs/heads/${item.branch}`,
            "DELETE",
            undefined,
            true,
          );
          deleted.push(item);
        } catch (error) {
          failed.push({ ...item, error: error.message });
        }
      }
      Object.assign(report, {
        deleted,
        failed,
        remaining: remove.length - deleted.length,
      });
      if (failed.length)
        console.log(
          `::warning::Couldn't delete ${failed.length} old release queue branches: ${failed[0].error}`,
        );
    }
    // The commit IDs in this line are enough to restore any branch.
    console.log(JSON.stringify({ branchSweep: report }));
  } catch (error) {
    console.log(
      `::warning::Couldn't check for old release queue branches: ${error.message}`,
    );
  }
}
