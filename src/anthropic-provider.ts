import { sessionBudgetCents } from "./run-limits.ts";
import { AsyncLocalStorage } from "node:async_hooks";
import { artifactInventory } from "./artifact-inventory.ts";
import type {
  ManagedSession,
  ManagedTurn,
  ManagedUsage,
} from "./managed-session.ts";
import Anthropic, { toFile } from "@anthropic-ai/sdk";
import { ANTHROPIC_SESSION_HOUR_MICROS } from "./pricing.ts";
import type {
  BetaManagedAgentsSession,
  BetaManagedAgentsSessionUsage,
} from "@anthropic-ai/sdk/resources/beta/sessions/sessions";
import type {
  BetaManagedAgentsEventParams,
  BetaManagedAgentsSessionEvent,
} from "@anthropic-ai/sdk/resources/beta/sessions/events";
import { APIError } from "openai";
import { AgentsAPI, MAX_ARTIFACT_PAGES } from "./provider.ts";
import type { PendingAction, ToolResult } from "./provider.ts";
import { ensure, redact } from "./domain.ts";
import { providerFetch } from "./provider-request.ts";
import {
  endedSessionRead,
  sessionChanged,
  sessionEnded,
} from "./ended-session.ts";
import { managedSandbox } from "./managed-sandbox.ts";
import type { AgentSessionItem } from "openai/resources/beta/agents/agents";
import { allSettled, eachTogether } from "./settled.ts";

type PageOptions = { limit: number; order: "asc" | "desc"; after?: string };
type TraceSnapshot = {
  api: AnthropicAgentsAPI;
  sessionId: string;
  events?: Promise<{
    events: BetaManagedAgentsSessionEvent[];
    truncated: boolean;
  }>;
};
const traceSnapshots = new AsyncLocalStorage<{ current?: TraceSnapshot }>();
const seconds = (date: string) => Date.parse(date) / 1000;
export function anthropicUsage(
  usage: BetaManagedAgentsSessionUsage,
): ManagedUsage | null {
  if (usage.input_tokens === undefined || usage.output_tokens === undefined)
    return null;
  const cached = usage.cache_read_input_tokens || 0;
  const five = usage.cache_creation?.ephemeral_5m_input_tokens || 0;
  const hour = usage.cache_creation?.ephemeral_1h_input_tokens || 0;
  const input = usage.input_tokens + cached + five + hour;
  return {
    input_tokens: input,
    input_tokens_details: { cached_tokens: cached },
    output_tokens: usage.output_tokens,
    output_tokens_details: { reasoning_tokens: 0 },
    total_tokens: input + usage.output_tokens,
    cache_write_5m_tokens: five,
    cache_write_1h_tokens: hour,
    provider_tool_micros:
      (usage.server_tool_use?.web_search_requests || 0) * 10000,
    runtime_micros: Math.ceil(
      ((usage.active_seconds || 0) * ANTHROPIC_SESSION_HOUR_MICROS) / 3600,
    ),
  };
}

export class AnthropicAgentsAPI extends AgentsAPI {
  readonly anthropic: Anthropic;
  budgetCents = 100;
  override get providerName() {
    return "Anthropic";
  }
  constructor(key: string, timeout = 30000) {
    super(undefined, timeout);
    this.anthropic = new Anthropic({
      apiKey: key,
      maxRetries: 0,
      timeout,
      fetch: (input, init) => providerFetch("anthropic", input, init),
      defaultHeaders: { "anthropic-beta": "managed-agents-2026-04-01" },
    });
  }
  override get apiKey() {
    return this.anthropic.apiKey || "";
  }
  private async call<T>(operation: () => PromiseLike<T>): Promise<T> {
    try {
      return await operation();
    } catch (error) {
      if (error instanceof Anthropic.APIError)
        throw APIError.generate(
          error.status,
          {
            error: {
              // Its own message can repeat the request, so only name the error.
              message: redact(
                `Anthropic request failed (${[error.status, error.type, error.requestID].filter(Boolean).join(", ")}).`,
                [this.apiKey],
              ),
              type: "provider_error",
              code: "anthropic_provider_error",
            },
          },
          undefined,
          error.headers,
        );
      throw error;
    }
  }
  private normalize(session: BetaManagedAgentsSession): ManagedSession {
    ensure(
      session.id &&
        ["running", "idle", "terminated", "rescheduling"].includes(
          session.status,
        ),
      "Anthropic returned an invalid session.",
      502,
    );
    ensure(
      session.agent.model?.id && Number.isFinite(seconds(session.created_at)),
      "Anthropic returned invalid session metadata.",
      502,
    );
    return {
      id: session.id,
      created_at: seconds(session.created_at),
      metadata: session.metadata || {},
      ...(session.budget
        ? { budgetCents: Number(session.budget.max_list_cost.amount) }
        : {}),
      status:
        session.status === "idle" || !!session.archived_at
          ? "idle"
          : session.status === "terminated" && !session.archived_at
            ? "failed"
            : "in_progress",
      usage: anthropicUsage(session.usage),
      required_actions: [],
      error:
        session.status === "terminated" && !session.archived_at
          ? "Anthropic session terminated."
          : null,
      agent: {
        id: session.agent.id,
        model: session.agent.model.id,
        instructions: session.agent.system,
      },
    };
  }
  // retrieve() also reads the whole conversation once a session is idle.
  override async working(id: string) {
    const session = await this.call(() =>
      this.anthropic.beta.sessions.retrieve(id),
    );
    return this.normalize(session).status === "in_progress";
  }
  override async retrieve(id: string, observe = true) {
    const raw = await this.call(() =>
      this.anthropic.beta.sessions.retrieve(id),
    );
    const session = this.normalize(raw);
    if (session.status === "in_progress") sessionChanged(this, id);
    else {
      sessionEnded(this, id, raw.updated_at);
      void endedSessionRead(this, id, "session", async () => session);
    }
    if (session.status === "idle") {
      const events = await this.conversation(id);
      const idle = events.findLast((e) => e.type === "session.status_idle");
      if (
        idle?.type === "session.status_idle" &&
        idle.stop_reason.type === "budget_reached"
      )
        session.budgetReached = true;
      if (
        idle?.type === "session.status_idle" &&
        idle.stop_reason.type === "requires_action"
      ) {
        const pending = new Set(idle.stop_reason.event_ids);
        const turn = this.turnsFrom(session, events).at(-1);
        session.required_actions = events.flatMap((e) =>
          e.type === "agent.custom_tool_use" && pending.has(e.id)
            ? [
                {
                  type: "function_call" as const,
                  call_id: e.id,
                  name: e.name,
                  arguments: e.input,
                  turn_id: turn?.id || e.id,
                },
              ]
            : [],
        );
        if (session.required_actions.length) session.status = "requires_action";
      }
    }
    if (observe) await this.observe?.(session, false);
    return session;
  }
  override get supportsBudgetResume() {
    return true;
  }
  override async setBudget(id: string, maxCostCents: number, heldCents = 0) {
    const amount = sessionBudgetCents(maxCostCents, heldCents);
    const current = await this.retrieve(id, false);
    // Setting the same ceiling again after a lost response must not restart work.
    if (current.budgetCents === amount) return current;
    ensure(
      (current.budgetCents ?? Infinity) < amount,
      "The session budget can only increase.",
      409,
    );
    sessionChanged(this, id);
    return this.normalize(
      await this.call(() =>
        this.anthropic.beta.sessions.update(id, {
          budget: {
            type: "limit",
            max_list_cost: { amount: String(amount), currency: "USD" },
          },
        }),
      ),
    );
  }
  // The session as this check last saw it if it has ended. Otherwise read it.
  private lastSeen(id: string, read: () => Promise<ManagedSession>) {
    return endedSessionRead(this, id, "session", read) ?? read();
  }
  private async send(id: string, events: BetaManagedAgentsEventParams[]) {
    sessionChanged(this, id);
    await this.call(() =>
      this.anthropic.beta.sessions.events.send(id, { events }),
    );
  }
  private async events(id: string, after?: string, limit = 100) {
    return this.call(() =>
      this.anthropic.beta.sessions.events.list(id, {
        limit,
        ...(after ? { after } : {}),
      }),
    );
  }
  override async withTraceSnapshot<T>(id: string, capture: () => Promise<T>) {
    const scope: { current?: TraceSnapshot } = {
      current: { api: this, sessionId: id },
    };
    try {
      return await traceSnapshots.run(scope, capture);
    } finally {
      // Release history even from async work that outlives the capture.
      scope.current = undefined;
    }
  }
  private async timeline(id: string) {
    const ended = endedSessionRead(this, id, "timeline", () =>
      this.readTimeline(id),
    );
    if (ended) {
      const { events, truncated } = await ended;
      const last = events.findLast((event) =>
        event.type.startsWith("session.status_"),
      );
      // The history can trail the status. Read it again until it shows the end.
      if (
        !truncated &&
        last?.type !== "session.status_idle" &&
        last?.type !== "session.status_terminated"
      )
        sessionChanged(this, id);
      return ended;
    }
    const snapshot = traceSnapshots.getStore()?.current;
    if (snapshot?.api !== this || snapshot.sessionId !== id)
      return this.readTimeline(id);
    // Share the in-flight read too. A failed capture drops it before retrying.
    return (snapshot.events ??= this.readTimeline(id));
  }
  // Traces keep the first 2,000 events of a longer session.
  private async readTimeline(id: string) {
    const events: BetaManagedAgentsSessionEvent[] = [];
    let page = await this.events(id);
    for (let i = 0; i < 20; i++) {
      events.push(...page.data);
      if (!page.hasNextPage()) return { events, truncated: false };
      page = await this.call(() => page.getNextPage());
    }
    return { events, truncated: true };
  }
  // Turn state and answers depend on the newest events. When the history is
  // too long to read in full, add the events of the latest turn.
  private async conversation(id: string) {
    const { events, truncated } = await this.timeline(id);
    if (!truncated) return events;
    const recent: BetaManagedAgentsSessionEvent[] = [];
    let page = await this.call(() =>
      this.anthropic.beta.sessions.events.list(id, {
        limit: 100,
        order: "desc",
        types: [
          "user.message",
          "user.interrupt",
          "agent.message",
          "agent.custom_tool_use",
          "session.status_idle",
          "session.status_terminated",
        ],
      }),
    );
    for (let i = 0; i < 20; i++) {
      recent.push(...page.data);
      if (
        page.data.some((event) => event.type === "user.message") ||
        !page.hasNextPage()
      ) {
        const known = new Set(events.map((event) => event.id));
        return [
          ...events,
          ...recent.reverse().filter((event) => !known.has(event.id)),
        ];
      }
      page = await this.call(() => page.getNextPage());
    }
    throw new Error(
      "The latest Anthropic turn exceeds the bounded read limit.",
    );
  }
  private turnsFrom(
    session: ManagedSession,
    events: BetaManagedAgentsSessionEvent[],
  ) {
    const turns: ManagedTurn[] = [];
    let current: ManagedTurn | undefined;
    for (const event of events) {
      if (event.type === "user.message") {
        const turn: ManagedTurn = {
          id: event.id,
          status: "in_progress",
          created_at: seconds(event.processed_at || new Date().toISOString()),
          started_at: seconds(event.processed_at || new Date().toISOString()),
          completed_at: null,
          usage: null,
          error: null,
          inactiveToolTurn: false,
        };
        current = turn;
        turns.push(current);
      }
      if (!current) continue;
      if (event.type === "user.interrupt") current.status = "cancelled";
      if (event.type === "session.status_idle") {
        if (current.status !== "cancelled")
          current.status =
            event.stop_reason.type === "end_turn"
              ? "completed"
              : ["requires_action", "budget_reached"].includes(
                    event.stop_reason.type,
                  )
                ? "waiting"
                : "failed";
        current.completed_at = seconds(event.processed_at);
        if (current.status === "failed")
          current.error = {
            code: "server_error",
            message: `Anthropic stopped: ${event.stop_reason.type}`,
          };
      }
      if (event.type === "session.status_terminated" && session.error) {
        current.status = "failed";
        current.error = {
          code: "server_error",
          message: "Anthropic session terminated.",
        };
      }
    }
    // Session usage is cumulative. Keep it on the session record rather than
    // duplicating the same total onto each conversation turn.
    return turns;
  }
  override async listItems(
    id: string,
    params: PageOptions,
    _options: { timeout: number },
  ) {
    const { events } = await this.timeline(id);
    let turnId = "";
    const data: AgentSessionItem[] = events.map((event) => {
      if (event.type === "user.message") turnId = event.id;
      if (event.type === "agent.message" || event.type === "user.message")
        return {
          id: event.id,
          type: "message",
          role: event.type === "agent.message" ? "assistant" : "user",
          phase: event.type === "agent.message" ? "final_answer" : null,
          turn_id: turnId,
          status: "completed",
          content: event.content.flatMap((b) =>
            b.type === "text" ? [{ type: "output_text", text: b.text }] : [],
          ),
        };
      return {
        id: event.id,
        type: "command_execution",
        turn_id: turnId,
        status: "is_error" in event && event.is_error ? "failed" : "completed",
        name:
          "name" in event
            ? event.name
            : event.type.replaceAll(".", " ").replaceAll("_", " "),
        command: event.type,
        output: JSON.stringify(event),
        created_at: seconds(event.processed_at || new Date().toISOString()),
        // SAFETY: Anthropic event mapped to OpenAI item shape; extra fields don't align structurally
      } as unknown as AgentSessionItem;
    });
    if (params.order === "desc") data.reverse();
    const start = params.after
      ? data.findIndex((item) => item.id === params.after) + 1
      : 0;
    ensure(
      !params.after || start > 0,
      "Anthropic trace cursor is unavailable.",
      502,
    );
    return {
      data: data.slice(start, start + params.limit),
      has_more: start + params.limit < data.length,
    };
  }
  override async listTurns(
    id: string,
    params: PageOptions,
    _options: { timeout: number },
  ) {
    const [session, events] = await Promise.all([
      this.lastSeen(id, async () =>
        this.normalize(
          await this.call(() => this.anthropic.beta.sessions.retrieve(id)),
        ),
      ),
      this.conversation(id),
    ]);
    const turns = this.turnsFrom(session, events);
    if (params.order === "desc") turns.reverse();
    const start = params.after
      ? turns.findIndex((t) => t.id === params.after) + 1
      : 0;
    ensure(
      !params.after || start > 0,
      "Anthropic turn cursor is unavailable.",
      502,
    );
    return {
      data: turns.slice(start, start + params.limit),
      has_more: start + params.limit < turns.length,
    };
  }
  override async latestTurn(id: string) {
    const page = await this.listTurns(
      id,
      { limit: 1, order: "desc" },
      { timeout: this.anthropic.timeout },
    );
    return page.data[0] || null;
  }
  override async finalAnswer(id: string, turnId: string) {
    let current = "";
    let answer = "";
    for (const event of await this.conversation(id)) {
      if (event.type === "user.message") current = event.id;
      if (current === turnId && event.type === "agent.message")
        answer = event.content
          .flatMap((b) => (b.type === "text" ? [b.text] : []))
          .join("\n");
    }
    return answer;
  }
  override async message(id: string, message: string) {
    await this.send(id, [
      { type: "user.message", content: [{ type: "text", text: message }] },
    ]);
  }
  // A session paused at its budget wakes shortly after the budget rises. An
  // interrupt sent before then is dropped, and the message waits behind the old
  // work. A session that stays at its budget refuses the message.
  private async waitUntilAwake(id: string) {
    for (let i = 0; i < 40; i++) {
      const page = await this.call(() =>
        this.anthropic.beta.sessions.events.list(id, {
          limit: 1,
          order: "desc",
          types: ["session.status_running", "session.status_idle"],
        }),
      );
      const latest = page.data[0];
      if (
        latest?.type !== "session.status_idle" ||
        latest.stop_reason.type !== "budget_reached"
      )
        return;
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
  }
  override async redirect(id: string, message: string) {
    await this.waitUntilAwake(id);
    await this.send(id, [
      { type: "user.interrupt" },
      { type: "user.message", content: [{ type: "text", text: message }] },
    ]);
  }
  override async lastMessage(id: string) {
    const message = (await this.conversation(id)).findLast(
      (event) => event.type === "agent.message",
    );
    return message?.type === "agent.message"
      ? message.content
          .flatMap((b) => (b.type === "text" ? [b.text] : []))
          .join("\n")
      : "";
  }
  override async cancel(id: string) {
    await this.send(id, [{ type: "user.interrupt" }]);
  }
  override async browserAccess() {
    return false;
  }
  override async findAttempt(attempt: string, since: number) {
    let page = await this.call(() =>
      this.anthropic.beta.sessions.list({
        limit: 100,
        "created_at[gte]": new Date(since - 60000).toISOString(),
        include_archived: true,
      }),
    );
    for (let i = 0; i < 4; i++) {
      const found = page.data.find((s) => s.metadata?.lux_attempt === attempt);
      if (found) return this.normalize(found);
      if (!page.hasNextPage()) return undefined;
      page = await this.call(() => page.getNextPage());
    }
    throw new Error(
      "Anthropic session reconciliation requires another attempt.",
    );
  }
  override async listDiagnostics(id: string) {
    const { events } = await this.timeline(id);
    return { data: events.slice(0, 100), has_more: events.length > 100 };
  }
  override async vaultCreate(input: Parameters<AgentsAPI["vaultCreate"]>[0]) {
    const v = await this.call(() =>
      this.anthropic.beta.vaults.create({
        display_name: input.name,
        metadata: input.metadata,
      }),
    );
    return { id: v.id, metadata: v.metadata };
  }
  override async vaultCredential(
    id: string,
    input: Parameters<AgentsAPI["vaultCredential"]>[1],
  ) {
    await this.call(() =>
      this.anthropic.beta.vaults.credentials.create(id, {
        display_name: input.name,
        auth: input.auth,
      }),
    );
  }
  override async vaultList(input: Parameters<AgentsAPI["vaultList"]>[0]) {
    const matches: { id: string; metadata: Record<string, string> }[] = [];
    let page = await this.call(() =>
      this.anthropic.beta.vaults.list({ limit: input.limit }),
    );
    for (let index = 0; index < 8; index++) {
      matches.push(
        ...page.data
          .filter((v) =>
            Object.entries(input.metadata).every(
              ([key, value]) => v.metadata[key] === value,
            ),
          )
          .map((v) => ({ id: v.id, metadata: v.metadata })),
      );
      if (!page.hasNextPage())
        return { data: matches, hasNextPage: () => false };
      page = await this.call(() => page.getNextPage());
    }
    throw new Error(
      "Anthropic vault reconciliation exceeds the bounded read limit.",
    );
  }
  override async vaultDelete(id: string) {
    await this.call(() => this.anthropic.beta.vaults.delete(id));
    return { deleted: true };
  }
  override async listArtifacts(id: string) {
    const listFiles = async () => {
      let page = await this.call(() =>
        this.anthropic.beta.files.list({ scope_id: id, limit: 100 }),
      );
      const files = [...page.data];
      for (
        let read = 1;
        page.hasNextPage() && read < MAX_ARTIFACT_PAGES;
        read++
      ) {
        const current = page;
        page = await this.call(() => current.getNextPage());
        files.push(...page.data);
      }
      return { files, more: page.hasNextPage() };
    };
    const readTurns = async () => {
      const session = await this.lastSeen(id, () => this.retrieve(id, false));
      return {
        session,
        turns: this.turnsFrom(session, await this.conversation(id)),
      };
    };
    const [{ files, more }, { session, turns }] = await Promise.all([
      listFiles(),
      readTurns(),
    ]);
    const turn = turns.at(-1);
    ensure(
      turn &&
        (session.budgetReached ||
          ["completed", "cancelled", "failed"].includes(turn.status)),
      "Anthropic artifacts require a stopped turn.",
      409,
    );
    // A turn that continues earlier work, interrupted or finished, also owns the
    // files that work saved.
    let first = turns.length - 1;
    while (["cancelled", "completed"].includes(turns[first - 1]?.status ?? ""))
      first--;
    const since = turns[first]!.created_at;
    return {
      data: files
        .filter((f) => f.downloadable && seconds(f.created_at) >= since)
        .sort((a, b) => seconds(b.created_at) - seconds(a.created_at))
        .map((f) => ({
          id: f.id,
          created_at: seconds(f.created_at),
          environment_id: "anthropic",
          object: "agent.session.artifact" as const,
          path:
            "/workspace/outputs/" + f.filename.replace(/^.*\/outputs\//, ""),
          session_id: id,
          turn_id: turn.id,
          size_bytes: f.size_bytes,
        })),
      has_more: more,
    };
  }
  override async artifactFile(
    id: string,
    turnId: string,
    path: string,
    maxBytes: number,
  ) {
    ensure(
      path.startsWith("/workspace/outputs/") && !path.split("/").includes(".."),
      "Invalid artifact path.",
    );
    const artifact = (await artifactInventory(this, id, turnId)).data.find(
      (f) => f.session_id === id && f.path === path && f.turn_id === turnId,
    );
    ensure(
      artifact && artifact.size_bytes <= maxBytes,
      "A bounded artifact from the completed turn is required.",
      409,
    );
    const response = await this.call(() =>
      this.anthropic.files.download(artifact.id),
    );
    ensure(response.body, "Anthropic artifact content is unavailable.", 502);
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let bytes = 0;
    try {
      for (;;) {
        const p = await reader.read();
        if (p.done) break;
        bytes += p.value.length;
        ensure(bytes <= maxBytes, "Artifact exceeds the storage limit.", 409);
        chunks.push(p.value);
      }
    } finally {
      await reader.cancel();
    }
    return Buffer.concat(chunks);
  }
  override async create(
    instructions: string,
    tools: Parameters<AgentsAPI["create"]>[1],
    input: string,
    runId: string,
    attempt = "",
    model = "claude-sonnet-5-5",
  ) {
    ensure(
      tools.every((t) => t.type === "function"),
      "Anthropic worker tools must be functions.",
      409,
    );
    const metadata = { lux_run: runId, lux_attempt: attempt };
    const createEnvironment = async () => {
      const environment = await this.call(() =>
        this.anthropic.beta.environments.create({
          name: `Lux ${attempt}`,
          metadata,
          config: { type: "cloud", networking: { type: "limited" } },
        }),
      );
      await this.resources?.remember("environment", environment.id);
      return environment.id;
    };
    const createAgent = async () => {
      const agent = await this.call(() =>
        this.anthropic.beta.agents.create({
          name: `Lux ${attempt}`,
          model,
          system: instructions,
          metadata,
          tools: tools.flatMap((t) =>
            t.type === "function"
              ? [
                  {
                    type: "custom" as const,
                    name: t.name,
                    description: t.description || "",
                    input_schema: { ...t.parameters, type: "object" as const },
                  },
                ]
              : [],
          ),
        }),
      );
      await this.resources?.remember("agent", agent.id);
      return agent.id;
    };
    // Neither needs the other. Both are known before a failure is reported.
    const setup = [createEnvironment(), createAgent()] as const;
    await allSettled([...setup]);
    const [environment, agent] = await Promise.all(setup);
    return this.normalize(
      await this.call(() =>
        this.anthropic.beta.sessions.create({
          agent,
          environment_id: environment,
          metadata,
          budget: {
            type: "limit",
            max_list_cost: {
              amount: String(
                sessionBudgetCents(this.budgetCents, this.reportReserveCents),
              ),
              currency: "USD",
            },
          },
          initial_events: [
            { type: "user.message", content: [{ type: "text", text: input }] },
          ],
        }),
      ),
    );
  }
  override async result(id: string, action: PendingAction, result: ToolResult) {
    const content: import("@anthropic-ai/sdk/resources/beta/sessions/events").BetaManagedAgentsUserCustomToolResultEventParams["content"] =
      [{ type: "text", text: result.success ? result.output : result.error }];
    for (const image of await this.toolImages(result)) {
      content.push({
        type: "image",
        source: {
          type: "base64",
          media_type: image.mediaType,
          data: image.data,
        },
      });
    }
    await this.send(id, [
      {
        type: "user.custom_tool_result",
        custom_tool_use_id: action.call_id,
        is_error: !result.success,
        content,
      },
    ]);
  }
  override async createVanilla(
    ...args: Parameters<AgentsAPI["createVanilla"]>
  ) {
    const request = this.vanillaRequest(...args);
    const runtime = managedSandbox(request, false, this.openStartPage);
    const metadata = request.metadata;
    const codeOnly = request.environment.network?.access === "disabled";
    const uploads: string[] = [];
    let agentId: string | undefined;
    let environmentId: string | undefined;
    try {
      const createEnvironment = async () => {
        const environment = await this.call(() =>
          this.anthropic.beta.environments.create({
            name: `Lux ${metadata.lux_attempt}`,
            metadata,
            config: {
              type: "cloud",
              ...(codeOnly
                ? {
                    networking: {
                      type: "limited" as const,
                      allowed_hosts: [],
                      allow_mcp_servers: false,
                      allow_package_managers: false,
                    },
                  }
                : {
                    networking: { type: "unrestricted" as const },
                    packages: {
                      npm: ["playwright@1.66.1"],
                      apt: ["passwd", "util-linux"],
                    },
                  }),
            },
          }),
        );
        environmentId = environment.id;
        await this.resources?.remember("environment", environment.id);
        return environment.id;
      };
      const mcpServers = request.agent.tools.flatMap((t) =>
        t.type === "mcp" && t.transport?.type === "http"
          ? [
              {
                type: "url" as const,
                name: t.server_label,
                url: t.transport.server_url,
              },
            ]
          : [],
      );
      const vaultIds = [...(request.vault_ids || [])];
      const authenticated = request.agent.tools.filter(
        (t) =>
          t.type === "mcp" &&
          t.transport?.type === "http" &&
          t.transport.authorization,
      );
      const createVault = async () => {
        if (!authenticated.length) return;
        const vault = await this.vaultCreate({
          name: "Lux selected MCP access",
          metadata,
        });
        await this.resources?.remember("vault", vault.id);
        vaultIds.push(vault.id);
        await allSettled(
          authenticated.map(async (tool) => {
            if (tool.type !== "mcp" || tool.transport?.type !== "http") return;
            const transport = tool.transport;
            await this.call(() =>
              this.anthropic.beta.vaults.credentials.create(vault.id, {
                display_name: tool.server_label,
                auth: {
                  type: "static_bearer",
                  mcp_server_url: transport.server_url,
                  token: transport.authorization!.replace(/^Bearer /, ""),
                },
              }),
            );
          }),
        );
      };
      const createAgent = async () => {
        const agent = await this.call(() =>
          this.anthropic.beta.agents.create({
            name: `Lux ${metadata.lux_attempt}`,
            model: args[4] || "claude-sonnet-5-5",
            system: runtime.instructions,
            metadata,
            tools: [
              {
                type: "agent_toolset_20260401",
                default_config: { permission_policy: { type: "always_allow" } },
                // These run outside the sandbox and could carry code out of it.
                ...(codeOnly
                  ? {
                      configs: [
                        { name: "web_fetch" as const, enabled: false },
                        { name: "web_search" as const, enabled: false },
                      ],
                    }
                  : {}),
              },
              ...mcpServers.map((s) => ({
                type: "mcp_toolset" as const,
                mcp_server_name: s.name,
                default_config: {
                  enabled: false,
                  permission_policy: { type: "always_allow" as const },
                },
                configs: (
                  request.agent.tools.find(
                    (t) => t.type === "mcp" && t.server_label === s.name,
                  ) as { allowed_tools: string[] }
                ).allowed_tools.map((name) => ({
                  name,
                  enabled: true,
                  permission_policy: { type: "always_allow" as const },
                })),
              })),
            ],
            mcp_servers: mcpServers,
          }),
        );
        agentId = agent.id;
        await this.resources?.remember("agent", agent.id);
        return agent.id;
      };
      const uploadFiles = () =>
        allSettled(
          (
            [
              ["lux-config.json", runtime.config],
              ["lux-bootstrap.cjs", runtime.bootstrap],
            ] as const
          ).map(async ([name, content]) => {
            const file = await this.call(async () =>
              this.anthropic.files.upload({
                file: await toFile(
                  Buffer.from(content),
                  `${metadata.lux_attempt}-${name}`,
                ),
              }),
            );
            uploads.push(file.id);
            await this.resources?.remember("file", file.id);
            return {
              type: "file" as const,
              file_id: file.id,
              mount_path: `/mnt/session/uploads/${name}`,
            };
          }),
        );
      // None of these needs another. Whatever was created is known before a
      // failure is reported, so cleanup finds it.
      const work = [
        createEnvironment(),
        createAgent(),
        createVault(),
        uploadFiles(),
      ] as const;
      await allSettled<unknown>([...work]);
      const [environment, agent, , resources] = await Promise.all(work);
      const session = await this.call(() =>
        this.anthropic.beta.sessions.create({
          agent,
          environment_id: environment,
          resources,
          metadata: {
            ...metadata,
            lux_uploads: resources.map((file) => file.file_id).join(","),
          },
          vault_ids: vaultIds,
          budget: {
            type: "limit",
            max_list_cost: {
              amount: String(
                sessionBudgetCents(this.budgetCents, this.reportReserveCents),
              ),
              currency: "USD",
            },
          },
          initial_events: [
            {
              type: "user.message",
              content: [{ type: "text", text: args[0] }],
            },
          ],
        }),
      );
      return this.normalize(session);
    } catch (error) {
      // A lost session-create response may have started paid work. Its parent
      // resources carry the attempt identity and remain for reconciliation.
      if (
        error instanceof APIError &&
        error.status &&
        error.status < 500 &&
        error.status !== 408
      ) {
        if (this.resources) await this.cleanupAttempt();
        else {
          for (const id of uploads)
            await this.call(() => this.anthropic.files.delete(id));
          if (agentId)
            await this.call(() => this.anthropic.beta.agents.archive(agentId!));
          if (environmentId)
            await this.call(() =>
              this.anthropic.beta.environments.delete(environmentId!),
            );
        }
      }
      throw error;
    }
  }
  override async cleanupAttempt() {
    await eachTogether(
      (await this.resources?.pending()) || [],
      async (resource) => {
        try {
          if (resource.kind === "file")
            await this.call(() => this.anthropic.files.delete(resource.id));
          else if (resource.kind === "agent")
            await this.call(() =>
              this.anthropic.beta.agents.archive(resource.id),
            );
          else if (resource.kind === "vault")
            await this.vaultDelete(resource.id);
          else if (resource.kind === "environment")
            await this.call(() =>
              this.anthropic.beta.environments.delete(resource.id),
            );
          else throw new Error("Unknown Anthropic resource kind.");
        } catch (error) {
          if (!(error instanceof APIError) || error.status !== 404) throw error;
        }
        await this.resources?.closed(resource.id);
      },
    );
  }
  override async delete(id: string) {
    const raw = await this.call(() =>
      this.anthropic.beta.sessions.retrieve(id),
    );
    const session = this.normalize(raw);
    ensure(
      ["idle", "failed"].includes(session.status),
      "Stop the Anthropic session before deleting it.",
      409,
    );
    await this.observe?.(session, true);
    // Archive first to release the sandbox even if later artifact deletion fails.
    await this.call(() => this.anthropic.beta.sessions.archive(id));
    if (this.resources) {
      await this.call(() => this.anthropic.beta.sessions.delete(id));
    } else {
      for (const file of (raw.metadata.lux_uploads || "")
        .split(",")
        .filter(Boolean))
        await this.call(() => this.anthropic.files.delete(file));
      if (raw.agent.id)
        await this.call(() => this.anthropic.beta.agents.archive(raw.agent.id));
      await this.call(() =>
        this.anthropic.beta.environments.delete(raw.environment_id),
      );
    }
    if (!this.resources)
      await this.call(() => this.anthropic.beta.sessions.delete(id));
  }
}
