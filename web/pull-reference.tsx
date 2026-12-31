import { PullStatus } from "./pull-status.tsx";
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
  return (
    <span className="pull-reference">
      <PullStatus
        state={
          (
            {
              Draft: "draft",
              Open: "open",
              Merged: "merged",
              Closed: "closed",
            } as const
          )[state]
        }
        number={id}
      />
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
