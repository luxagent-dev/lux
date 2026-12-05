import type { Run, RunState } from "./domain.ts";

export const terminalRun = (state: string) =>
  ["completed", "stopped", "failed"].includes(state);

// A blocked run may await intervention, or have ended after sandbox cleanup.
export const runFinished = (run: {
  state: string;
  completedAt?: string | null;
}) => terminalRun(run.state) || (run.state === "blocked" && !!run.completedAt);

const protectedTransitions: Partial<Record<RunState, readonly RunState[]>> = {
  pausing: ["pausing", "paused", "stopping", "cleaning", "blocked"],
  stopping: ["stopping", "cleaning", "stopped", "blocked"],
  cleaning: ["cleaning", "completed", "stopped", "blocked"],
  completed: ["completed"],
  stopped: ["stopped"],
  failed: ["failed"],
};

export function canTransitionRun(
  run: Pick<Run, "state" | "continuation"> &
    Partial<Pick<Run, "snapshot" | "fixCheck" | "execution" | "completedAt">>,
  next: RunState,
  continuation?: Run["continuation"],
) {
  if (
    run.state === "stopping" &&
    ["completed", "failed"].includes(next) &&
    (run.execution === "openai_hosted" ||
      (run.snapshot?.agent.mode === "vanilla" && !run.fixCheck))
  )
    return true;
  if (
    runFinished(run) &&
    next === "queued" &&
    continuation?.number === (run.continuation?.number || 0) + 1
  )
    return true;
  if (runFinished(run) && run.state === "blocked") return next === "blocked";
  return protectedTransitions[run.state]?.includes(next) ?? true;
}
