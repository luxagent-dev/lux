import { runFinished } from "./run-transitions.ts";
import { nativeExecution } from "./native-execution.ts";
import type { Run, Resource } from "./domain.ts";

// Closing a run acknowledges it; it does not prove remote resources are gone.
// Every surface uses these facts to determine whether cleanup is confirmed.
export function evaluateRunCleanup(
  run: Run,
  worker: { state: string } | null,
  sessions: { session_id: string; closed: boolean }[],
  resources: Pick<Resource, "state">[],
) {
  const known = new Set(sessions.map((session) => session.session_id));
  const untrackedSession = [
    run.sessionId,
    run.explorerSessionId,
    ...(run.verifierSessionIds || []),
  ].some((id) => id && !known.has(id));
  const computeRemoved = worker
    ? worker.state === "retired"
    : nativeExecution(run) && runFinished(run);
  return {
    untrackedSession,
    cleanupComplete:
      computeRemoved &&
      !run.sessionCreating &&
      (!run.apiVault || run.apiVault.state === "deleted") &&
      !untrackedSession &&
      sessions.every((session) => session.closed) &&
      resources.every((resource) => resource.state === "complete"),
  };
}
