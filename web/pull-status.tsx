import {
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
  ready: ["Ready to merge", OpenPullIcon],
  merged: ["Merged", MergedPullIcon],
  pending: ["Pending", HistoryIcon],
  blocked: ["Blocked", WarningIcon],
  closed: ["Closed", ClosePullRequestIcon],
} as const;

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
        {state === "ready" && <CheckIcon size={12} />}
      </span>
      {label}
      {number && " #" + number}
    </span>
  );
}
