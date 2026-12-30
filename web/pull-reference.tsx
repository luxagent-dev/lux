import {
  DraftPullIcon,
  OpenPullIcon,
  MergedPullIcon,
  ClosePullRequestIcon,
} from "./icons.tsx";
export type PullState = "Draft" | "Open" | "Merged" | "Closed";
export function PullReference({
  state,
  id,
  url,
}: {
  state: PullState;
  id: string;
  url: string;
}) {
  const Icon =
    state === "Draft"
      ? DraftPullIcon
      : state === "Merged"
        ? MergedPullIcon
        : state === "Closed"
          ? ClosePullRequestIcon
          : OpenPullIcon;
  return (
    <span className="pull-reference">
      <span className="pull-state" data-pull={state}>
        <Icon />
        {state} #{id}
      </span>
      <a
        href={url}
        target="_blank"
        rel="noreferrer"
        aria-label={`Open in GitHub, pull request #${id}`}
      >
        Open in GitHub
      </a>
    </span>
  );
}
