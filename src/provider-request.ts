import { executionSignal } from "./execution-scope.ts";
import type { ProviderId } from "./models.ts";
import { observe } from "./observability.ts";

// Every request to a model provider goes through here, so each one leaves a log
// line and a trace step, and stops when the work that needed it stops.
export function providerFetch(
  provider: ProviderId,
  input: Parameters<typeof fetch>[0],
  init?: RequestInit,
) {
  const request = input instanceof Request ? input : undefined;
  const sessionId = new URL(request?.url ?? String(input)).pathname.match(
    /\/(?:sessions|interactions)\/([a-zA-Z0-9_-]+)(?:\/|$)/,
  )?.[1];
  const own = init?.signal ?? request?.signal;
  const scope = executionSignal();
  return observe(
    "provider.request",
    { provider, sessionId, method: init?.method || request?.method || "GET" },
    () =>
      fetch(input, {
        ...init,
        signal: AbortSignal.any([
          ...(own ? [own] : []),
          ...(scope ? [scope] : []),
        ]),
      }),
  );
}
