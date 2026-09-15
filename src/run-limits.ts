import type { Run } from "./domain.ts";

export function runLimits(run: Run) {
  return (
    run.continuation || {
      actionLimit: run.snapshot.agent.maxActions,
      toolCallLimit: run.snapshot.agent.maxActions * 4,
      minutes: run.snapshot.agent.maxMinutes,
    }
  );
}
