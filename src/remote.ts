import { executionSignal } from "./execution-scope.ts";
import { localRuntime, localControlOrigin } from "./runtime.ts";
import { randomUUID } from "node:crypto";
import { ensure, UserError } from "./domain.ts";
import type { Run } from "./domain.ts";
import type { Storage } from "./storage.ts";
import { AgentsAPI } from "./provider.ts";
import type { AgentToolParam } from "openai/resources/beta/agents/agents";
import type { PendingAction, ToolResult } from "./provider.ts";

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
export class RemoteAgentsAPI extends AgentsAPI {
  rpc: RPC;
  constructor(rpc: RPC) {
    super("remote-only");
    this.rpc = rpc;
  }
  override create(
    _instructions: string,
    _tools: AgentToolParam[],
    _input: string,
    runId: string,
    attempt?: string,
  ) {
    return this.rpc<Awaited<ReturnType<AgentsAPI["create"]>>>(
      "provider",
      "create",
      [runId, attempt],
      executionSignal(),
    );
  }
  override retrieve(id: string) {
    return this.rpc<Awaited<ReturnType<AgentsAPI["retrieve"]>>>(
      "provider",
      "retrieve",
      [id],
      executionSignal(),
    );
  }
  override latestTurn(id: string) {
    return this.rpc<Awaited<ReturnType<AgentsAPI["latestTurn"]>>>(
      "provider",
      "latestTurn",
      [id],
      executionSignal(),
    );
  }
  override result(id: string, action: PendingAction, result: ToolResult) {
    return this.rpc<Awaited<ReturnType<AgentsAPI["result"]>>>(
      "provider",
      "result",
      [id, action, result],
      executionSignal(),
    );
  }
  override message(id: string, message: string) {
    return this.rpc<Awaited<ReturnType<AgentsAPI["message"]>>>(
      "provider",
      "message",
      [id, message],
      executionSignal(),
    );
  }
  override cancel(id: string) {
    return this.rpc<Awaited<ReturnType<AgentsAPI["cancel"]>>>(
      "provider",
      "cancel",
      [id],
      executionSignal(),
    );
  }
  override findAttempt(attempt: string, since: number) {
    return this.rpc<Awaited<ReturnType<AgentsAPI["findAttempt"]>>>(
      "provider",
      "findAttempt",
      [attempt, since],
      executionSignal(),
    );
  }
}
