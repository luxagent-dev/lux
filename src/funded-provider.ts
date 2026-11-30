import { saveTrace, traceStep, modelTraceSecrets, spanId } from "./traces.ts";
import { randomUUID } from "node:crypto";
import type {
  ResponseInput,
  Response as ModelResponse,
  FunctionTool,
} from "openai/resources/responses/responses";
import type {
  AgentSession,
  AgentToolParam,
  TokenUsage,
} from "openai/resources/beta/agents/agents";
import { AgentsAPI } from "./provider.ts";
import type { PendingAction, ToolResult } from "./provider.ts";
import type { Run } from "./domain.ts";
import { MODEL, ensure, canSendRunInput } from "./domain.ts";
import { screenshotSchema, toolImageIdsSchema } from "./finding-report.ts";
import type { PostgresStore } from "./postgres.ts";
import { seal, unseal } from "./secrets.ts";
import { recordModelUsage, workerEstimate } from "./costs.ts";

const outputLimit = 4096;
const inputLimit = 200000;
type SavedSession = {
  instructions: string;
  tools: FunctionTool[];
  input: ResponseInput;
  session: AgentSession;
  turn: NonNullable<Awaited<ReturnType<AgentsAPI["latestTurn"]>>> | null;
};

// Prepaid requests use explicit input/output bounds. An uncertain request keeps
// its full ceiling reserved and is never sent again.
export class FundedAPI extends AgentsAPI {
  readonly store: PostgresStore;
  readonly run: Run;
  constructor(store: PostgresStore, run: Run) {
    super(process.env.OPENAI_API_KEY);
    this.store = store;
    this.run = run;
  }
  private context(id: string) {
    return `${this.store.owner}:${this.run.id}:${id}`;
  }
  private async load(id: string): Promise<SavedSession> {
    const row = (
      await this.store.query(
        "SELECT value FROM lux_funded_sessions WHERE owner=$1 AND run_id=$2 AND id=$3",
        [this.store.owner, this.run.id, id],
      )
    ).rows[0];
    ensure(row, "Session is outside this run.", 403);
    return JSON.parse(unseal(row.value, this.context(id)));
  }
  private async save(id: string, value: SavedSession) {
    await this.store.query(
      "UPDATE lux_funded_sessions SET value=$4 WHERE owner=$1 AND run_id=$2 AND id=$3",
      [
        this.store.owner,
        this.run.id,
        id,
        seal(JSON.stringify(value), this.context(id)),
      ],
    );
  }
  private async generate(
    id: string,
    saved: SavedSession,
    allowPausedInput = false,
  ) {
    const body = {
      model: this.run.model || MODEL,
      instructions: saved.instructions,
      tools: saved.tools,
      input: saved.input,
      max_output_tokens: outputLimit,
      service_tier: "default" as const,
      store: false,
      include: ["reasoning.encrypted_content" as const],
      parallel_tool_calls: false,
      reasoning: { effort: "medium" as const },
      prompt_cache_options: { mode: "explicit" as const },
    };
    let imageTokens = 0;
    const bytes = Buffer.byteLength(
      JSON.stringify(body, (_key, value) => {
        if (value?.type === "input_image") {
          ensure(
            value.detail === "high",
            "Prepaid images require bounded detail.",
          );
          // High detail is at most 2500 patches, with a 1.2 model multiplier.
          imageTokens += 4096;
          return { ...value, image_url: "" };
        }
        return value;
      }),
    );
    // Encrypted reasoning can restore prior output tokens beyond its byte size.
    const inputCeiling =
      bytes + imageTokens + (saved.session.usage?.output_tokens || 0);
    ensure(
      inputCeiling <= inputLimit,
      "The model input limit is reached. Start a new run with a smaller task.",
      409,
    );
    const price = this.run.billing!.modelPrice;
    // UTF-8 bytes bound text tokens. Include the documented cache-write premium
    // even though this request has no explicit cache breakpoint.
    const ceiling = Math.ceil(
      (inputCeiling * price.inputMicrosPerMillion * 2.25 +
        outputLimit * price.outputMicrosPerMillion) /
        1000000,
    );
    const requestId = randomUUID();
    await this.store.transaction(async () => {
      const pending = await this.store.query(
        "SELECT 1 FROM lux_funded_requests WHERE owner=$1 AND run_id=$2 AND state='pending' LIMIT 1",
        [this.store.owner, this.run.id],
      );
      ensure(
        !pending.rowCount,
        "A model request has an uncertain result. Its funds remain reserved.",
        409,
      );
      const reservation = (
        await this.store.query(
          "SELECT reserved_usd_micros,settled_at FROM lux_prepaid_reservations WHERE owner=$1 AND run_id=$2 FOR UPDATE",
          [this.store.owner, this.run.id],
        )
      ).rows[0];
      ensure(
        reservation && !reservation.settled_at,
        "Prepaid funds are unavailable.",
        402,
      );
      const quote = (
        await this.store.query(
          "SELECT worker_nanos_per_second FROM lux_reservations WHERE owner=$1 AND run_id=$2 ORDER BY attempt_id LIMIT 1",
          [this.store.owner, this.run.id],
        )
      ).rows[0];
      ensure(
        quote && quote.worker_nanos_per_second !== null,
        "Worker price is unavailable.",
        503,
      );
      const nanos = Number(quote.worker_nanos_per_second);
      const workerCeiling = workerEstimate(
        new Date(0),
        new Date((this.run.snapshot.agent.maxMinutes + 10) * 60000),
        nanos,
      )!;
      const markup = (100 + this.run.billing!.markupPercent) / 100;
      const chargedSpent = Number(
        (
          await this.store.query(
            "SELECT COALESCE(sum(ceil(actual_micros::numeric*$3/100)),0) AS spent FROM lux_funded_requests WHERE owner=$1 AND run_id=$2",
            [
              this.store.owner,
              this.run.id,
              100 + this.run.billing!.markupPercent,
            ],
          )
        ).rows[0].spent,
      );
      const projected =
        chargedSpent +
        Math.ceil(ceiling * markup) +
        Math.ceil(workerCeiling * markup);
      if (projected > Number(reservation.reserved_usd_micros)) {
        await this.store.update("run", this.run.id, {
          state: "stopping",
          stopReason: "Prepaid usage limit reached",
        });
        return;
      }
      const current = await this.store.get("run", this.run.id);
      ensure(
        (allowPausedInput && canSendRunInput(current)) ||
          (["queued", "running", "verifying"].includes(current.state) &&
            Date.now() < current.deadline),
        "The run is not active. Resume it before sending input.",
        409,
      );
      await this.store.query(
        "INSERT INTO lux_funded_requests(id,owner,run_id,session_id,ceiling_micros,state) VALUES($1,$2,$3,$4,$5,'pending')",
        [requestId, this.store.owner, this.run.id, id, ceiling],
      );
    });
    const claimed = await this.store.query(
      "SELECT 1 FROM lux_funded_requests WHERE id=$1",
      [requestId],
    );
    ensure(
      claimed.rowCount,
      "Prepaid credits cannot fund the next model request and worker cleanup.",
      409,
    );
    let response: ModelResponse;
    try {
      response = await this.client.responses.create(body);
    } catch (error) {
      // A rejected request is known not to have generated tokens. Network and
      // timeout failures remain pending because the provider can have accepted it.
      if (
        error &&
        typeof error === "object" &&
        "status" in error &&
        Number(error.status) >= 400 &&
        Number(error.status) < 500 &&
        Number(error.status) !== 408
      )
        await this.store.query(
          "UPDATE lux_funded_requests SET state='settled',actual_micros=0 WHERE id=$1",
          [requestId],
        );
      throw error;
    }
    const raw = response.usage;
    ensure(raw, "Model usage is unavailable. Funds remain reserved.", 503);
    const usage: TokenUsage = {
      input_tokens: raw.input_tokens,
      input_tokens_details: {
        cached_tokens: raw.input_tokens_details.cached_tokens,
      },
      output_tokens: raw.output_tokens,
      output_tokens_details: {
        reasoning_tokens: raw.output_tokens_details.reasoning_tokens,
      },
      total_tokens: raw.total_tokens,
    };
    const actual = Math.ceil(
      ((raw.input_tokens - raw.input_tokens_details.cached_tokens) *
        price.inputMicrosPerMillion +
        raw.input_tokens_details.cached_tokens *
          price.cachedInputMicrosPerMillion +
        raw.output_tokens * price.outputMicrosPerMillion) /
        1000000,
    );
    ensure(
      actual <= ceiling,
      "Provider usage exceeds the reserved request limit. Funds remain reserved.",
      503,
    );
    const calls = response.output.filter(
      (item) => item.type === "function_call",
    );
    const prior = saved.session.usage;
    const totalUsage: TokenUsage = {
      input_tokens: (prior?.input_tokens || 0) + usage.input_tokens,
      input_tokens_details: {
        cached_tokens:
          (prior?.input_tokens_details.cached_tokens || 0) +
          usage.input_tokens_details.cached_tokens,
      },
      output_tokens: (prior?.output_tokens || 0) + usage.output_tokens,
      output_tokens_details: {
        reasoning_tokens:
          (prior?.output_tokens_details.reasoning_tokens || 0) +
          usage.output_tokens_details.reasoning_tokens,
      },
      total_tokens: (prior?.total_tokens || 0) + usage.total_tokens,
    };
    saved.session = {
      ...saved.session,
      usage: totalUsage,
      status:
        response.status === "failed" || response.status === "incomplete"
          ? "failed"
          : calls.length
            ? "requires_action"
            : "idle",
      required_actions: calls.map((call) => ({
        type: "function_call",
        turn_id: response.id,
        call_id: call.call_id,
        name: call.name,
        arguments: JSON.parse(call.arguments),
      })),
    };
    saved.turn = {
      id: response.id,
      status:
        response.status === "failed" || response.status === "incomplete"
          ? "failed"
          : "completed",
      ...(response.status === "incomplete"
        ? {
            error: {
              code: "max_output_tokens",
              message: "The bounded model output limit was reached.",
            },
          }
        : {}),
      usage,
      created_at: Date.now() / 1000,
      inactiveToolTurn: false,
    } as SavedSession["turn"];
    saved.input.push(
      ...(response.output.filter((item) =>
        ["function_call", "message", "reasoning"].includes(item.type),
      ) as ResponseInput),
    );
    await this.store.transaction(async () => {
      await recordModelUsage(
        this.store,
        this.run,
        saved.session.metadata.lux_attempt!,
        id,
        response.id,
        "completed",
        usage,
      );
      await recordModelUsage(
        this.store,
        this.run,
        saved.session.metadata.lux_attempt!,
        id,
        "__session__",
        "completed",
        totalUsage,
      );
      await this.store.query(
        "UPDATE lux_funded_requests SET state='settled',actual_micros=$2,response_id=$3 WHERE id=$1",
        [requestId, actual, response.id],
      );
      await this.save(id, saved);
    });
    await saveTrace(
      this.store,
      this.run,
      traceStep(this.run, `turn:${id}:${response.id}`, {
        parentId: spanId(`run:${this.run.id}`),
        type: "turn",
        name: "Bounded model request",
        status: response.status || "completed",
        sessionId: id,
        turnId: response.id,
        timing: "provider",
      }),
      {
        output: response.output,
        usage: response.usage,
        maxOutputTokens: outputLimit,
      },
      await modelTraceSecrets(this.store, this.run, this.client.apiKey),
    );
    return saved.session;
  }
  override async create(
    instructions: string,
    tools: AgentToolParam[],
    input: string,
    runId: string,
    attempt = randomUUID(),
  ) {
    ensure(runId === this.run.id, "Wrong run.", 403);
    const id = `funded_${randomUUID()}`;
    const saved: SavedSession = {
      instructions,
      tools: tools.map((tool) => {
        ensure(
          tool.type === "function",
          "Prepaid tests require bounded function tools.",
          409,
        );
        return {
          type: "function",
          name: tool.name,
          description: tool.description,
          parameters: tool.parameters,
          strict: false,
        };
      }),
      input: [{ role: "user", content: input }],
      session: {
        id,
        agent: { model: this.run.model || MODEL },
        status: "idle",
        required_actions: [],
        usage: {
          input_tokens: 0,
          input_tokens_details: { cached_tokens: 0 },
          output_tokens: 0,
          output_tokens_details: { reasoning_tokens: 0 },
          total_tokens: 0,
        },
        metadata: { lux_run: runId, lux_attempt: attempt },
        // SAFETY: locally-constructed session satisfies AgentSession at runtime; SDK type has nominal extras
      } as unknown as AgentSession,
      turn: null,
    };
    await this.store.query(
      "INSERT INTO lux_funded_sessions(id,owner,run_id,attempt,value) VALUES($1,$2,$3,$4,$5)",
      [
        id,
        this.store.owner,
        runId,
        attempt,
        seal(JSON.stringify(saved), this.context(id)),
      ],
    );
    await this.store.query(
      "INSERT INTO lux_sessions(session_id,owner,run_id,phase) VALUES($1,$2,$3,$4) ON CONFLICT DO NOTHING",
      [id, this.store.owner, runId, this.run.phase],
    );
    return this.generate(id, saved);
  }
  override async retrieve(id: string) {
    return (await this.load(id)).session;
  }
  override async latestTurn(id: string) {
    return (await this.load(id)).turn;
  }
  override async findAttempt(attempt: string, _since: number) {
    const row = (
      await this.store.query(
        "SELECT id FROM lux_funded_sessions WHERE owner=$1 AND run_id=$2 AND attempt=$3",
        [this.store.owner, this.run.id, attempt],
      )
    ).rows[0];
    return row ? this.retrieve(row.id) : undefined;
  }
  override async message(id: string, message: string) {
    const saved = await this.load(id);
    ensure(
      !saved.session.required_actions.length,
      "Finish the pending tool call before sending input.",
      409,
    );
    saved.input.push({ role: "user", content: message });
    await this.generate(id, saved, true);
    // SAFETY: funded provider handles events locally; returns empty list matching SDK shape
    return { object: "list", data: [] } as unknown as Awaited<
      ReturnType<AgentsAPI["message"]>
    >;
  }
  override async result(id: string, action: PendingAction, result: ToolResult) {
    const saved = await this.load(id);
    ensure(
      saved.session.required_actions.some(
        (call) =>
          call.type === "function_call" && call.call_id === action.call_id,
      ),
      "Tool call is not pending.",
      409,
    );
    const images =
      result.success && result.imageEvidenceIds?.length
        ? await Promise.all(
            toolImageIdsSchema
              .parse(result.imageEvidenceIds)
              .map(async (evidenceId) => {
                ensure(
                  this.readImage,
                  "Private image evidence is unavailable.",
                );
                return screenshotSchema.parse(await this.readImage(evidenceId));
              }),
          )
        : [];
    saved.input.push({
      type: "function_call_output",
      call_id: action.call_id,
      output: images.length
        ? [
            { type: "input_text", text: JSON.stringify(result) },
            ...images.map((image) => ({
              type: "input_image" as const,
              detail: "high" as const,
              image_url: `data:${image.mediaType};base64,${image.data}`,
            })),
          ]
        : JSON.stringify(result),
    });
    saved.session.required_actions = saved.session.required_actions.filter(
      (call) =>
        call.type !== "function_call" || call.call_id !== action.call_id,
    );
    if (saved.session.required_actions.length) await this.save(id, saved);
    else await this.generate(id, saved);
    // SAFETY: funded provider handles events locally; returns empty list matching SDK shape
    return { object: "list", data: [] } as unknown as Awaited<
      ReturnType<AgentsAPI["result"]>
    >;
  }
  override async cancel(id: string) {
    ensure(
      !(
        await this.store.query(
          "SELECT 1 FROM lux_funded_requests WHERE owner=$1 AND run_id=$2 AND session_id=$3 AND state='pending' LIMIT 1",
          [this.store.owner, this.run.id, id],
        )
      ).rowCount,
      "Provider work has an uncertain result. Cleanup and funds remain pending.",
      409,
    );
    const saved = await this.load(id);
    for (const call of saved.session.required_actions) {
      if (call.type !== "function_call") continue;
      saved.input.push({
        type: "function_call_output",
        call_id: call.call_id,
        output: JSON.stringify({
          success: false,
          error:
            "Model work was cancelled. Inspect saved evidence before repeating an action.",
        }),
      });
    }
    saved.session.status = "idle";
    saved.session.required_actions = [];
    await this.save(id, saved);
    // SAFETY: funded provider handles events locally; returns empty list matching SDK shape
    return { object: "list", data: [] } as unknown as Awaited<
      ReturnType<AgentsAPI["cancel"]>
    >;
  }
  override async delete(id: string) {
    await this.load(id);
    await this.store.query(
      "UPDATE lux_sessions SET closed=true WHERE owner=$1 AND run_id=$2 AND session_id=$3",
      [this.store.owner, this.run.id, id],
    );
    const saved = await this.load(id);
    saved.input = [];
    saved.tools = [];
    saved.instructions = "";
    saved.session.status = "idle";
    saved.session.required_actions = [];
    await this.save(id, saved);
    return { id, deleted: true } as Awaited<ReturnType<AgentsAPI["delete"]>>;
  }
}
