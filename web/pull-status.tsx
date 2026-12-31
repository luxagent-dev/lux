import type { Review } from "../src/reviews.ts";
import {
  AlertCircleIcon,
  CheckIcon,
  ClosePullRequestIcon,
  DraftPullIcon,
  HistoryIcon,
  MergedPullIcon,
  OpenPullIcon,
  WarningIcon,
} from "./icons.tsx";

const states = {
  draft: ["Draft", DraftPullIcon],
  open: ["Open", OpenPullIcon],
  review: ["Ready for review", OpenPullIcon],
  ready: ["Ready to merge", CheckIcon],
  merged: ["Merged", MergedPullIcon],
  pending: ["Pending", HistoryIcon],
  checks_running: ["Checks running", HistoryIcon],
  checks_failed: ["Checks failed", AlertCircleIcon],
  conflicts: ["Merge conflicts", WarningIcon],
  unavailable: ["Can't merge yet", WarningIcon],
  closed: ["Closed", ClosePullRequestIcon],
} as const;

// Detail responses may include explicit approval and write eligibility.
// A list result or a legacy response must never upgrade an open PR.
export function reviewStatus(review: Review, canDecide: boolean) {
  if (review.draft) return "draft";
  if (review.publication?.current === false) return "unavailable";
  if (review.mergeBlocker) return review.mergeIssue ?? "unavailable";
  if (!review.checked) return "pending";
  if (
    canDecide &&
    review.canWrite &&
    review.mergeReady &&
    review.checksPassed &&
    review.evidence &&
    review.publication?.current
  )
    return "ready";
  return "review";
}

// Only use "ready" after a current merge eligibility check. An open PR
// alone tells us nothing about GitHub's required reviews or checks.
export function PullStatus({
  state,
  number,
}: {
  state: keyof typeof states;
  number?: string;
}) {
  const [label, Icon] = states[state];
  return (
    <span className="pull-state" data-pull={label}>
      <span className="pull-glyph" aria-hidden>
        <Icon />
      </span>
      {label}
      {number && " #" + number}
    </span>
  );
}
