import type { Run } from "./domain.ts";

export const MAX_RUN_SESSIONS = 100;

export function runLimits(run: Run) {
  return (
    run.continuation || {
      actionLimit: run.snapshot.agent.maxActions,
      toolCallLimit: run.snapshot.agent.maxActions * 4,
      minutes: run.snapshot.agent.maxMinutes,
    }
  );
}
