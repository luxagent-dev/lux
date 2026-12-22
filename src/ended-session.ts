import { AsyncLocalStorage } from "node:async_hooks";

// One check of a run looks at an ended session many times: its turns, report,
// trace, files and diagnostics. An ended session changes only when it is sent
// something, so a provider can keep what it read until the check ends.
//
// | Session in this check | Event                          | Next   | Effect      |
// | unknown               | provider sees that it ended    | ended  | keep reads  |
// | ended                 | ended again, same version      | ended  | reuse reads |
// | ended                 | version changed                | ended  | read again  |
// | ended                 | working again, or sent a       | unknown| drop reads  |
// |                       | message, interrupt or budget   |        |             |
// | any                   | check ends                     | (final)| drop reads  |
type Ended = {
  api: object;
  sessionId: string;
  version: string;
  reads: Map<string, Promise<unknown>>;
};
const checks = new AsyncLocalStorage<{ ended?: Ended }>();

export async function withSessionCheck<T>(check: () => Promise<T>) {
  const scope: { ended?: Ended } = {};
  try {
    return await checks.run(scope, check);
  } finally {
    // Also release the reads from any async work that outlives the check.
    scope.ended = undefined;
  }
}

const endedSession = (api: object, sessionId: string) => {
  const ended = checks.getStore()?.ended;
  return ended?.api === api && ended.sessionId === sessionId
    ? ended
    : undefined;
};

export function sessionEnded(api: object, sessionId: string, version: string) {
  const scope = checks.getStore();
  if (scope && endedSession(api, sessionId)?.version !== version)
    scope.ended = { api, sessionId, version, reads: new Map() };
}

export function sessionChanged(api: object, sessionId: string) {
  const scope = checks.getStore();
  if (scope && endedSession(api, sessionId)) scope.ended = undefined;
}

// Returns undefined unless this check saw the session end. A failed read is
// not kept.
export function endedSessionRead<T>(
  api: object,
  sessionId: string,
  name: string,
  read: () => Promise<T>,
): Promise<T> | undefined {
  const reads = endedSession(api, sessionId)?.reads;
  if (!reads) return;
  const kept = reads.get(name);
  // SAFETY: each name is read by one provider method, so its type is fixed.
  if (kept) return kept as Promise<T>;
  const started = read();
  reads.set(name, started);
  started.catch(() => reads.delete(name));
  return started;
}
