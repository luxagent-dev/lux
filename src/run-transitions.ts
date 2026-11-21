import type { Run, RunState } from "./domain.ts";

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
    Partial<Pick<Run, "snapshot" | "fixCheck">>,
  next: RunState,
  continuation?: Run["continuation"],
) {
  if (
    run.state === "stopping" &&
    next === "completed" &&
    run.snapshot?.agent.mode === "vanilla" &&
    !run.fixCheck
  )
    return true;
  if (
    ["completed", "stopped", "failed"].includes(run.state) &&
    next === "queued" &&
    continuation?.number === (run.continuation?.number || 0) + 1
  )
    return true;
  return protectedTransitions[run.state]?.includes(next) ?? true;
}
