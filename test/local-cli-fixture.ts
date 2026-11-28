// Offline provider transport for the real local command; no model is called.
import { AgentsAPI } from "../src/provider.ts";
import type { PendingAction, ToolResult } from "../src/provider.ts";
import { localCli } from "../src/local-cli.ts";
import { MODEL } from "../src/domain.ts";
class FixtureAPI extends AgentsAPI {
  index = 0;
  evidence = "";
  override async create() {
    return { id: "local-fixture", agent: { model: MODEL } } as Awaited<
      ReturnType<AgentsAPI["create"]>
    >;
  }
  override async retrieve() {
    if (process.env.LUX_CLI_SCENARIO === "wait")
      return {
        id: "local-fixture",
        agent: { model: MODEL },
        status: "running",
        usage: { input_tokens: 1, output_tokens: 1 },
        required_actions: [],
      } as unknown as Awaited<ReturnType<AgentsAPI["retrieve"]>>;
    const tools = [
      { name: "http_request", arguments: { url: "/", method: "GET" } },
      { name: "http_request", arguments: { url: "/", method: "POST" } },
      {
        name: "finish",
        arguments: {
          summary:
            "GET worked; POST was blocked by the configured scope. No qualifying bug found.",
        },
      },
    ];
    const action = tools[this.index]!;
    const session = {
      id: "local-fixture",
      agent: { model: MODEL },
      status: "requires_action",
      usage: { input_tokens: 100, output_tokens: 10 },
      required_actions: [
        {
          type: "function_call",
          call_id: String(this.index),
          turn_id: "turn",
          ...action,
        },
      ],
    } as unknown as Awaited<ReturnType<AgentsAPI["retrieve"]>>;
    await this.observe?.(session, false);
    return session;
  }
  override async result(
    _id: string,
    _action: PendingAction,
    result: ToolResult,
  ) {
    if (this.index === 0 && !result.success) throw new Error("GET failed");
    if (
      this.index === 1 &&
      (result.success || !result.error.includes("Outside scope"))
    )
      throw new Error("POST was not blocked");
    this.index++;
  }
  override async cancel() {}
  override async delete() {
    return {
      id: "local-fixture",
      deleted: true,
      object: "agent.session.deleted",
    } as Awaited<ReturnType<AgentsAPI["delete"]>>;
  }
}
process.exitCode = await localCli(
  process.argv.slice(2),
  new FixtureAPI("offline"),
);
