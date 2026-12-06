import { AsyncLocalStorage } from "node:async_hooks";
import * as Effect from "effect/Effect";

// Bridge structured cancellation to Promise-based SDKs. Each task has its own
// async context, including callbacks scheduled by its browser and MCP clients.
const execution = new AsyncLocalStorage<AbortSignal>();
export const executionSignal = () => execution.getStore();
export const withExecutionSignal = <T>(
  signal: AbortSignal,
  work: () => Promise<T>,
) => execution.run(signal, work);

export function executionTask<A>(operation: () => Promise<A>) {
  return Effect.callback<A, unknown>((resume, signal) => {
    const settled = withExecutionSignal(signal, async () => {
      try {
        signal.throwIfAborted();
        resume(Effect.succeed(await operation()));
      } catch (error) {
        resume(Effect.fail(error));
      }
    });
    // Wait for the interrupted Promise's journal/error handling before cleanup.
    // An interrupted task must not keep writing alongside its successor.
    return Effect.promise(() => settled);
  });
}
