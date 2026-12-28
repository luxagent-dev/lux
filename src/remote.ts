import { executionSignal } from "./execution-scope.ts";
import { AgentsAPI } from "./provider.ts";
import type { AgentToolParam } from "openai/resources/beta/agents/agents";
import type { PendingAction, ToolResult } from "./provider.ts";
import type { RPC } from "./worker-transport.ts";

export { remoteConnection, remoteStore, type RPC } from "./worker-transport.ts";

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
