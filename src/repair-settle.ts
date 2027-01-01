import { runFinished } from "./run-transitions.ts";
import type { Run } from "./domain.ts";
import type { Storage } from "./storage.ts";
import type { PostgresStore } from "./postgres.ts";
import type { RepairResult } from "./repair-plan.ts";
import { repairGithub, validateRepairRepository } from "./repair-github.ts";
import { gh } from "./github-deployments.ts";
import type { GithubRequest } from "./github-deployments.ts";
import { log, withLogContext } from "./operational-logs.ts";
import { allSettled } from "./settled.ts";

// A fix that ended while publishing may or may not have reached GitHub. Lux
// reads GitHub and settles it. It only reads: it never changes a branch or PR.
//
// | On GitHub                                   | Outcome      | Then           |
// | no branch or PR, or the PR is as it was     | cleared      | can be retried |
// | an open PR at exactly the commit Lux made   | published    | saved as result|
// | anything else                               | needs_review | stays blocked  |
// | GitHub or the repository can't be read      | unavailable  | stays blocked  |

// A write may still be in flight when a run ends. Requests that publish stop
// within 75 seconds on hosted Lux. Without that limit, the 26 writes of the
// largest fix end within 6 minutes, at 12 seconds each.
export const SETTLE_AFTER_MS = 15 * 60000;
// Background checks repeat: hourly while GitHub can't be read, and daily while a
// fix needs a person, so it settles after they tidy up on GitHub.
const HOUR_MS = 60 * 60000;
const REVIEW_RECHECK_MS = 24 * HOUR_MS;
// A check makes about five short reads. With less time than this, wait for the
// next tick instead of reporting that GitHub can't be read.
const MIN_CHECK_MS = 3000;

export const stuckRepairDueAt = `GREATEST(
  COALESCE(data->>'completedAt',data->>'updatedAt')::timestamptz+interval '${SETTLE_AFTER_MS} milliseconds',
  to_timestamp((data->>'repairSettleAfter')::bigint/1000.0))`;
export const stuckRepair = `kind='run' AND data ? 'repair' AND data#>'{repair,fork}' IS NULL AND data->>'repairPublishing'='true'
  AND jsonb_typeof(data->'repairResult') IS DISTINCT FROM 'object'
  AND (data->>'state' IN ('completed','stopped','failed')
    OR (data->>'state'='blocked' AND data->>'completedAt' IS NOT NULL))`;

type Found =
  | { outcome: "cleared" }
  | { outcome: "published"; githubId?: number; result: RepairResult }
  | { outcome: "needs_review" | "unavailable"; message: string };
export type Settled = {
  outcome: Found["outcome"] | "too_early";
  message: string;
};

const isStuck = (run: Run) =>
  !run.repair?.fork &&
  runFinished(run) &&
  !!run.repairPublishing &&
  !run.repairResult;

async function readPublication(api: GithubRequest, run: Run): Promise<Found> {
  const plan = run.repair!;
  const review = (message: string): Found => ({
    outcome: "needs_review",
    message,
  });
  // Lists answer "none" with an empty list, so a missing branch or PR can't be
  // confused with lost access, which fails.
  await validateRepairRepository(api, plan.repository);
  const root = `/repos/${plan.repository}`;
  const owner = plan.repository.split("/")[0]!;
  const [refs, pulls] = await allSettled([
    api(`${root}/git/matching-refs/heads/${plan.branch}`).then((value) =>
      gh.matchingRefs.parse(value),
    ),
    api(
      `${root}/pulls?state=all&per_page=100&head=${encodeURIComponent(`${owner}:${plan.branch}`)}`,
    ).then((value) => gh.pulls.parse(value)),
  ]);
  const head = refs.find((item) => item.ref === `refs/heads/${plan.branch}`)
    ?.object.sha;
  if (!pulls.length) {
    if (!head && !plan.pullNumber) return { outcome: "cleared" };
    return review(
      head
        ? `The branch ${plan.branch} is on GitHub without a pull request. If you don't need it, delete it. Lux checks again within a day and then lets you retry.`
        : `Pull request #${plan.pullNumber} and its branch are missing on GitHub. Check what happened to them.`,
    );
  }
  const pr = pulls[0]!;
  const number = plan.pullNumber || pr.number;
  if (
    pulls.length > 1 ||
    pr.number !== number ||
    pr.state !== "open" ||
    pr.head.ref !== plan.branch ||
    pr.head.sha !== head ||
    pr.base.ref !== (plan.baseBranch || "main") ||
    pr.base.repo.full_name.toLowerCase() !== plan.repository.toLowerCase()
  )
    return review(
      `Pull request #${number} was changed or closed on GitHub. Review it there before you do more work on this bug.`,
    );
  if (plan.pullNumber && head === plan.startSha) return { outcome: "cleared" };
  // A commit ID covers every file and its parent, so the same ID proves the PR
  // holds the checked fix. The description names the commit it was written for.
  if (run.repairCommit === head && pr.body?.includes(head))
    return {
      outcome: "published",
      githubId: pr.id,
      result: {
        number: pr.number,
        url: pr.html_url,
        commit: head,
        state: pr.draft ? "draft" : "review",
      },
    };
  return review(
    `Lux can't confirm that pull request #${number} holds the fix it checked. Review its changes on GitHub.`,
  );
}

// Settles one stuck fix. Returns nothing when the run is not stuck.
export async function settleRepair(
  store: Storage,
  run: Run,
  connect: () => Promise<GithubRequest>,
  source: "retry" | "background",
): Promise<Settled | undefined> {
  if (!run.repair || !isStuck(run)) return;
  const ended = Date.parse(run.completedAt || run.updatedAt || "");
  const wait = ended + SETTLE_AFTER_MS - Date.now();
  if (!(wait <= 0))
    return {
      outcome: "too_early",
      message: `This fix ended a short time ago and may still be reaching GitHub. Try again in ${Math.ceil((wait || SETTLE_AFTER_MS) / 60000)} minutes.`,
    };
  let found: Found;
  try {
    found = await readPublication(await connect(), run);
  } catch {
    // The cause can name the repository, so it is not logged.
    found = {
      outcome: "unavailable",
      message:
        "Lux couldn't read this repository on GitHub and will check again within the hour. If this continues, check the GitHub connection and its access to the repository.",
    };
  }
  const message =
    found.outcome === "cleared"
      ? `Nothing from this fix reached GitHub. ${run.repair.revision < 3 ? "You can retry it." : "It was the last of three attempts at this bug."}`
      : found.outcome === "published"
        ? `Pull request #${found.result.number} holds this fix.`
        : `Lux could not confirm whether this fix was published. ${found.message}`;
  const settled = await store.transaction(async () => {
    const current = await store.get("run", run.id);
    // Another check settled it, or the run changed, while Lux read GitHub.
    if (!isStuck(current) || current.completedAt !== run.completedAt)
      return false;
    // Keep an error about something else, such as a sandbox left running.
    const replace =
      !current.error ||
      /^(Lux did not publish this fix|Lux could not confirm whether)/.test(
        current.error,
      );
    const updated = await store.update("run", run.id, {
      repairSettleAfter:
        Date.now() +
        (found.outcome === "unavailable" ? HOUR_MS : REVIEW_RECHECK_MS),
      ...(replace
        ? { error: found.outcome === "published" ? undefined : message }
        : {}),
      ...(found.outcome === "cleared"
        ? { repairPublishing: false, repairCommit: undefined }
        : {}),
      ...(found.outcome === "published" ? { repairResult: found.result } : {}),
    });
    if (found.outcome === "published")
      await store.recordPublication?.(updated, found.githubId);
    return true;
  });
  if (!settled) return;
  withLogContext({ runId: run.id }, () =>
    log.info("repair.settled", {
      outcome: found.outcome,
      source,
      firstCheck: !run.repairSettleAfter,
    }),
  );
  return { outcome: found.outcome, message };
}

// Settles the latest attempt at a finding before someone retries it.
export async function settleRepairForRetry(
  store: PostgresStore,
  findingId: string,
) {
  const run = (
    await store.query(
      `SELECT data FROM lux_records WHERE owner=$1 AND kind='run'
       AND data ? 'repair' AND data#>>'{repair,findingId}'=$2 ORDER BY data->>'createdAt' DESC,sequence DESC LIMIT 1`,
      [store.owner, findingId],
    )
  ).rows[0]?.data as Run | undefined;
  if (!run) return;
  const settled = await settleRepair(
    store,
    run,
    () => connectGithub(store, run),
    "retry",
  );
  return settled && { ...settled, runId: run.id };
}

// Settles at most one stuck fix of an account on each call.
export async function settleStuckRepair(
  store: PostgresStore,
  deadline: number,
) {
  if (deadline - Date.now() < MIN_CHECK_MS) return;
  const run = (
    await store.query(
      `SELECT data FROM lux_records WHERE owner=$1 AND ${stuckRepair}
       AND ${stuckRepairDueAt}<=now() ORDER BY ${stuckRepairDueAt},sequence LIMIT 1`,
      [store.owner],
    )
  ).rows[0]?.data as Run | undefined;
  if (!run) return;
  // Claim the check before external reads, so one failing fix can't hold back
  // the others.
  await store.update("run", run.id, {
    repairSettleAfter: Date.now() + HOUR_MS,
  });
  const signal = AbortSignal.timeout(Math.max(1, deadline - Date.now()));
  return settleRepair(
    store,
    run,
    () => connectGithub(store, run, signal),
    "background",
  );
}

async function connectGithub(
  store: PostgresStore,
  run: Run,
  signal?: AbortSignal,
) {
  const project = await store.get("project", run.snapshot.project.id);
  return repairGithub(store, project.repairSettings!, signal);
}
