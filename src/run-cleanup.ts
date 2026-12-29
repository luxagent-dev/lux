import { runFinished } from "./run-transitions.ts";
import { nativeExecution } from "./native-execution.ts";
import type { Run, Resource } from "./domain.ts";

// State | event | condition | next state
// stopping | provider lists no session or vault | 15 minutes since stop | ended
// stopping | provider lists no session or vault | sooner | stopping
// queued/running/pausing/paused | provider rejects the key | 15 minutes since the last successful check | stopping
// stopping | provider rejects the key | 15 minutes since stop | blocked, unconfirmed
// stopping | any other failure | 24 hours since stop | blocked, unconfirmed
// stopping | any failure on a credit run | always | stopping
//
// A create request ends within 30 seconds, so a session or vault that the
// provider still does not list after 15 minutes was never created.
export const CLEANUP_CONFIRM_MS = 15 * 60000;
export const CLEANUP_GIVE_UP_MS = 24 * 60 * 60000;
export const stopOlderThan = (
  run: Pick<Run, "stoppingAt">,
  ms: number,
  now = Date.now(),
) => !!run.stoppingAt && now - Date.parse(run.stoppingAt) >= ms;

// The saved fields the rule below reads, besides the agent's mode.
export const cleanupFields = [
  "id",
  "state",
  "completedAt",
  "execution",
  "fixCheck",
  "sessionId",
  "explorerSessionId",
  "verifierSessionIds",
  "sessionCreating",
  "cleanupUnconfirmedAt",
  "apiVault",
] as const;
export type CleanupRun = Pick<Run, (typeof cleanupFields)[number]> & {
  snapshot: { agent: Pick<Run["snapshot"]["agent"], "mode"> };
};

// Closing a run acknowledges it; it does not prove remote resources are gone.
// Every surface uses these facts to determine whether cleanup is confirmed.
export function evaluateRunCleanup(
  run: CleanupRun,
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
      !run.cleanupUnconfirmedAt &&
      !run.sessionCreating &&
      (!run.apiVault || run.apiVault.state === "deleted") &&
      !untrackedSession &&
      sessions.every((session) => session.closed) &&
      resources.every((resource) => resource.state === "complete"),
  };
}
