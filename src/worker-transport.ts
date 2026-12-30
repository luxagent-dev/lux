import { localRuntime, localControlOrigin } from "./runtime.ts";
import { randomUUID } from "node:crypto";
import { ensure, UserError } from "./domain.ts";
import type { Records, Run } from "./domain.ts";
import type { Storage } from "./storage.ts";

export function remoteConnection(origin: string, runId: string, token: string) {
  ensure(
    new URL(origin).protocol === "https:" ||
      process.env.LUX_TEST_TRANSPORT === "1" ||
      (localRuntime() && localControlOrigin(origin, true) === origin),
    "Worker control requests require HTTPS.",
  );
  return async function rpc<T>(
    operation: string,
    method: string,
    args: unknown[] = [],
    signal?: AbortSignal,
  ): Promise<T> {
    const body = JSON.stringify(
      { runId, requestId: randomUUID(), method, args },
      (_key, value) => (value === undefined ? null : value),
    );
    const timeout = signal
      ? AbortSignal.any([signal, AbortSignal.timeout(45000)])
      : AbortSignal.timeout(45000);
    const send = () =>
      fetch(`${origin}/api/worker/${operation}`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${token}`,
        },
        body,
        signal: timeout,
        redirect: "error",
      });
    // A server can close an idle kept-alive connection as this request reuses
    // it. Send once more with the same request ID: the control plane journals
    // writes by that ID, so a write that did arrive is never applied twice.
    const response = await send().catch((error: unknown) => {
      const code = (error as { cause?: { code?: string } }).cause?.code;
      if (
        timeout.aborted ||
        !["ECONNRESET", "EPIPE", "UND_ERR_SOCKET"].includes(code ?? "")
      )
        throw error;
      return send();
    });
    const data = (await response.json()) as { value: T; error?: string };
    if (!response.ok)
      throw new UserError(
        `Worker ${operation}.${method} failed (HTTP ${response.status}). ${data.error || "Control request failed."}`,
        response.status,
      );
    return data.value;
  };
}
export type RPC = ReturnType<typeof remoteConnection>;
export function remoteStore(rpc: RPC, checkRun?: (run: Run) => void): Storage {
  // oxlint-disable-next-line typescript/consistent-type-assertions -- The proxy implements every Storage method over RPC.
  return new Proxy({} as Storage, {
    get(_target, property) {
      if (property === "transaction")
        return () => {
          throw new Error("Workers cannot create runs.");
        };
      if (property === "close" || property === "release") return async () => {};
      if (property === "claim") return async () => true;
      if (property === "hydrate")
        return async (record: Records[keyof Records]) =>
          "observation" in record
            ? rpc("store", "get", ["evidence", record.id])
            : record;
      return async (...args: unknown[]) => {
        if (checkRun && property === "get" && args[0] === "run") {
          const run = await rpc<Run>("store", "get", args);
          checkRun(run);
          return run;
        }
        return rpc("store", String(property), args);
      };
    },
  });
}
