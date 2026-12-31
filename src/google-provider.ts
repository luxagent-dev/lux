import { AsyncLocalStorage } from "node:async_hooks";
import { z } from "zod";
import { artifactInventory } from "./artifact-inventory.ts";
import {
  createManagedBrowser,
  activateManagedBrowser,
  managedBrowserArtifacts,
  managedBrowserFile,
  stopManagedBrowser,
  type BrowserAllocation,
} from "./managed-browser.ts";
import { MANAGED_BROWSER_PRICE } from "./managed-browser-price.ts";
import { randomUUID } from "node:crypto";
import { APIError } from "openai";
import type { AgentSessionItem } from "openai/resources/beta/agents/agents";
import { AgentsAPI, type PendingAction, type ToolResult } from "./provider.ts";
import type {
  ManagedSession,
  ManagedTurn,
  ManagedUsage,
} from "./managed-session.ts";
import { ensure, PRIVATE_MODEL_MESSAGE, UserError, redact } from "./domain.ts";
import { digest } from "./secrets.ts";
import { providerFetch } from "./provider-request.ts";
import { currentModel, modelPrice, type ModelId } from "./models.ts";
import { UnsupportedExecutionPolicy } from "./native-execution.ts";
import { managedSandbox } from "./managed-sandbox.ts";
import type { GoogleJournal, GoogleRecord } from "./google-journal.ts";
import { GOOGLE_RECORD_PREFIX } from "./google-journal.ts";
import { allSettled, eachTogether } from "./settled.ts";
export { memoryGoogleJournal } from "./google-journal.ts";

const googleSessionId = (attempt: string) =>
  GOOGLE_RECORD_PREFIX.session + digest(attempt).slice(0, 40);

const tokenCount = z.number().int().nonnegative().safe().optional();
const stepSchema = z.looseObject({
  id: z.string().optional(),
  type: z.string(),
  name: z.string().optional(),
  arguments: z.unknown().optional(),
  call_id: z.string().optional(),
  content: z
    .array(z.looseObject({ type: z.string(), text: z.string().optional() }))
    .optional(),
});
const interactionSchema = z.looseObject({
  id: z.string().min(1),
  status: z.enum([
    "in_progress",
    "queued",
    "completed",
    "requires_action",
    "incomplete",
    "cancelled",
    "failed",
  ]),
  created: z.string().optional(),
  updated: z.string().optional(),
  steps: z.array(stepSchema).optional(),
  usage: z
    .looseObject({
      total_input_tokens: tokenCount,
      total_cached_tokens: tokenCount,
      total_output_tokens: tokenCount,
      total_thought_tokens: tokenCount,
    })
    .optional(),
  error: z.unknown().optional(),
});
type Interaction = z.infer<typeof interactionSchema>;
const failureBody = z.object({
  error: z.object({
    status: z.string().regex(/^[A-Z_]{3,64}$/),
    details: z
      .array(
        z.object({
          "@type": z.string().optional(),
          reason: z.string().optional(),
          retryDelay: z.string().optional(),
        }),
      )
      .optional(),
  }),
});
const environmentSchema = z.object({ id: z.string() });
const outputFilesSchema = z.object({
  next_page_token: z.string().optional(),
  files: z
    .array(
      z.object({
        type: z.string(),
        path: z.string(),
        created: z.string().optional(),
        modified: z.string().optional(),
        size_bytes: z.union([z.number(), z.string()]).optional(),
      }),
    )
    .optional(),
});
type SessionRecord = GoogleRecord & {
  kind: "session";
  phase:
    | "preparing"
    | "ready"
    | "starting"
    | "uncertain"
    | "rejected"
    | "closing"
    | "closed";
  created: number;
  model: string;
  instructions: string;
  tools: unknown[];
  environment?: string;
  turns: Interaction[];
  queued: string[];
  results: Record<string, unknown>;
  budgetCents: number;
  price?: ReturnType<typeof modelPrice>;
  cancelRequested?: boolean;
  browser?: BrowserAllocation;
};
type Vault = GoogleRecord & {
  kind: "vault";
  credentials: { id: string; variable?: string; hosts: string[] }[];
  closed: boolean;
};
type PageOptions = { limit: number; order: "asc" | "desc"; after?: string };
type TraceSnapshot = {
  api: GoogleAgentsAPI;
  sessionId: string;
  record?: Promise<SessionRecord>;
};
const traceSnapshots = new AsyncLocalStorage<{ current?: TraceSnapshot }>();
// Transitions: absent -> preparing (claim identity); preparing -> ready after
// environment/uploads; ready -> starting before POST; starting -> ready only
// after saving its ID, otherwise uncertain. No uncertain POST is ever replayed.
// ready+active message -> queued; ready+stopped message -> starting. Stop clears
// queued input before cancellation; closing deletes children before closed.
export class GoogleAgentsAPI extends AgentsAPI {
  budgetCents = 100;
  private key: string;
  private journal: GoogleJournal;
  private timeout: number;
  override get providerName() {
    return "Google";
  }
  override get apiKey() {
    return this.key;
  }
  constructor(key: string, journal: GoogleJournal, timeout = 30000) {
    super(undefined, timeout);
    this.key = key;
    this.journal = journal;
    this.timeout = timeout;
  }
  private async response(
    path: string,
    method = "GET",
    body?: unknown,
  ): Promise<Response> {
    const response = await providerFetch(
      "google",
      "https://generativelanguage.googleapis.com" + path,
      {
        method,
        redirect: "error",
        headers: {
          "x-goog-api-key": this.key,
          "content-type": "application/json",
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: AbortSignal.timeout(this.timeout),
      },
    );
    if (!response.ok) {
      // Its own message can repeat the request, so only name the error.
      const detail = failureBody.safeParse(
        await response.json().catch(() => undefined),
      );
      const failure = detail.data?.error;
      // Resource exhaustion can also mean a hard quota. Keep only the
      // machine-readable retry signal, never the provider response text.
      const details = failure?.details ?? [];
      const limited =
        response.status === 429 &&
        failure?.status === "RESOURCE_EXHAUSTED" &&
        !details.some((d) => d.reason && d.reason !== "RATE_LIMIT_EXCEEDED") &&
        (details.some(
          (d) =>
            d.reason === "RATE_LIMIT_EXCEEDED" ||
            (d["@type"] === "type.googleapis.com/google.rpc.RetryInfo" &&
              /^\d+(?:\.\d+)?s$/.test(d.retryDelay ?? "")),
        ) ||
          // Request identifiers carry no quota or billing decision.
          (/^\d+$/.test(response.headers.get("retry-after") ?? "") &&
            details.every(
              (d) =>
                d["@type"] === "type.googleapis.com/google.rpc.RequestInfo" &&
                d.reason === undefined &&
                d.retryDelay === undefined,
            )));
      throw APIError.generate(
        response.status,
        {
          error: {
            message: `Google request failed (${[response.status, detail.data?.error.status].filter(Boolean).join(", ")}).`,
            type: "provider_error",
            code: limited ? "google_rate_limited" : "google_provider_error",
          },
        },
        undefined,
        response.headers,
      );
    }
    return response;
  }
  async request(
    path: string,
    method = "GET",
    body?: unknown,
  ): Promise<unknown> {
    const r = await this.response("/v1beta" + path, method, body);
    const text = await r.text();
    return text ? (JSON.parse(text) as unknown) : {};
  }
  private async session(id: string) {
    const r = await this.journal.get(id);
    ensure(r?.kind === "session", "Google session is unavailable.", 404);
    return r as SessionRecord;
  }
  private valid(raw: unknown): Interaction {
    const parsed = interactionSchema.safeParse(raw);
    ensure(parsed.success, "Google returned an invalid interaction.", 502);
    return parsed.data;
  }
  private active(raw?: Interaction) {
    return !!raw && ["in_progress", "queued"].includes(raw.status);
  }
  private usage(r: SessionRecord): ManagedUsage | null {
    if (!r.turns.some((t) => t.usage)) return null;
    const total = (
      key:
        | "total_input_tokens"
        | "total_cached_tokens"
        | "total_output_tokens"
        | "total_thought_tokens",
    ) => r.turns.reduce((n, t) => n + (t.usage?.[key] || 0), 0);
    const input = total("total_input_tokens"),
      thought = total("total_thought_tokens"),
      output = total("total_output_tokens") + thought;
    return {
      input_tokens: input,
      input_tokens_details: { cached_tokens: total("total_cached_tokens") },
      output_tokens: output,
      output_tokens_details: { reasoning_tokens: thought },
      total_tokens: input + output,
    };
  }
  private normalize(r: SessionRecord): ManagedSession {
    const last = r.turns.at(-1);
    const pending =
      r.phase === "ready" && last?.status === "requires_action"
        ? (last.steps || []).filter(
            (s) => s.type === "function_call" && !r.results[s.id!],
          )
        : [];
    for (const step of pending)
      ensure(
        typeof step.id === "string" &&
          typeof step.name === "string" &&
          step.arguments !== null &&
          typeof step.arguments === "object",
        "Google returned an invalid function call.",
        502,
      );
    const failed =
      ["uncertain", "rejected"].includes(r.phase) ||
      last?.status === "failed" ||
      last?.status === "incomplete";
    return {
      id: r.id,
      created_at: r.created,
      metadata: r.metadata,
      agent: {
        id: "antigravity-preview-09-2026",
        model: currentModel(r.model),
        instructions: r.instructions,
      },
      usage: this.usage(r),
      status:
        r.phase === "closed"
          ? "idle"
          : failed
            ? "failed"
            : pending.length
              ? "requires_action"
              : ["preparing", "starting"].includes(r.phase) ||
                  this.active(last) ||
                  r.queued.length
                ? "in_progress"
                : "idle",
      error: failed
        ? last?.status === "incomplete"
          ? "Google agent reached its token limit."
          : "Google interaction could not finish. Cleanup is required."
        : null,
      required_actions: pending.map((s) => ({
        type: "function_call",
        call_id: s.id!,
        name: s.name!,
        arguments: s.arguments as Record<string, unknown>,
        turn_id: last!.id,
      })),
    };
  }
  private async refresh(r: SessionRecord) {
    if (r.phase !== "ready") return r;
    const last = r.turns.at(-1);
    if (last) {
      const next = this.valid(
        await this.request("/interactions/" + encodeURIComponent(last.id)),
      );
      if (JSON.stringify(last) !== JSON.stringify(next)) {
        r.turns[r.turns.length - 1] = next;
        await this.journal.save(r);
      }
    }
    return r;
  }
  private watched?: { session: string; interaction: string };
  // retrieve() also reads and saves the journal, and can start a queued turn.
  // Read the journal once, then only the interaction that was running.
  override async working(id: string) {
    if (this.watched?.session !== id) {
      const last = (await this.session(id)).turns.at(-1);
      if (!last || !this.active(last)) return false;
      this.watched = { session: id, interaction: last.id };
    }
    return this.active(
      this.valid(
        await this.request(
          "/interactions/" + encodeURIComponent(this.watched.interaction),
        ),
      ),
    );
  }
  override async retrieve(id: string, observe = true) {
    let r = await this.refresh(await this.session(id));
    if (
      r.phase === "ready" &&
      !this.active(r.turns.at(-1)) &&
      r.turns.at(-1)?.status !== "requires_action" &&
      r.queued.length
    ) {
      const input = r.queued.join("\n");
      r.queued = [];
      r = await this.start(r, input);
    }
    const current = this.normalize(r);
    if (observe) await this.observe?.(current, false);
    return current;
  }
  private async start(r: SessionRecord, input: unknown) {
    ensure(
      r.phase === "ready",
      "Google interaction creation is already claimed. Cleanup is required.",
      409,
    );
    ensure(r.turns.length < 100, "Google session turn limit reached.", 409);
    const spent = this.usage(r);
    // Bind the allowance to this session's selected model and saved rates.
    const price = r.price || modelPrice(r.model as ModelId);
    const maxRate = Math.max(
      price.inputMicrosPerMillion,
      price.outputMicrosPerMillion,
    );
    const micros = spent
      ? Math.ceil(
          ((spent.input_tokens - spent.input_tokens_details.cached_tokens) *
            price.inputMicrosPerMillion +
            spent.input_tokens_details.cached_tokens *
              price.cachedInputMicrosPerMillion +
            spent.output_tokens * price.outputMicrosPerMillion) /
            1000000,
        )
      : 0;
    const remaining = r.budgetCents * 10000 - micros - 50000;
    ensure(remaining > 0, "Google run cost limit reached.", 409);
    r.phase = "starting";
    await this.journal.save(r);
    let bound = false;
    try {
      const previous = r.turns.at(-1)?.id;
      const raw = this.valid(
        await this.request("/interactions", "POST", {
          agent: "antigravity-preview-09-2026",
          agent_config: {
            type: "antigravity",
            model: currentModel(r.model),
            max_total_tokens: String(
              Math.max(1, Math.floor((remaining * 1000000) / maxRate)),
            ),
          },
          environment: r.environment,
          background: true,
          system_instruction: r.instructions,
          tools: r.tools,
          input,
          ...(previous ? { previous_interaction_id: previous } : {}),
          labels: r.metadata,
        }),
      );
      // Bind the response to the latest revision when stop arrived during
      // allocation. Retry only the local write, never the paid provider POST.
      for (let attempt = 0; attempt < 3; attempt++) {
        r = await this.session(r.id);
        if (!r.turns.some((t) => t.id === raw.id)) r.turns.push(raw);
        r.results = {};
        r.phase = "ready";
        try {
          await this.journal.save(r);
          bound = true;
          break;
        } catch (error) {
          if (attempt === 2) {
            await this.resources?.remember("interaction", raw.id);
            throw error;
          }
        }
      }
      await this.resources?.remember("interaction", raw.id);
      if (r.cancelRequested) {
        await this.cancel(r.id);
        return await this.session(r.id);
      }
      return r;
    } catch (error) {
      if (bound) throw error;
      r = await this.session(r.id);
      r.phase =
        error instanceof APIError &&
        error.status &&
        error.status < 500 &&
        error.status !== 408
          ? "rejected"
          : "uncertain";
      // Journal write is advisory; a save failure must not block the provider response.
      await this.journal.save(r).catch(() => {});
      throw error;
    }
  }
  private async prepare(
    instructions: string,
    tools: unknown[],
    runId: string,
    attempt: string,
    model: string,
    env: Record<string, unknown> = {},
  ) {
    const id = googleSessionId(attempt || runId);
    ensure(
      !(await this.journal.get(id)),
      "Google attempt already exists. Reconcile it before starting another.",
      409,
    );
    const r: SessionRecord = {
      id,
      revision: 0,
      kind: "session",
      metadata: { lux_run: runId, lux_attempt: attempt },
      phase: "preparing",
      created: Date.now() / 1000,
      model,
      instructions,
      tools,
      turns: [],
      queued: [],
      results: {},
      budgetCents: this.budgetCents,
      price: modelPrice(model as ModelId),
    };
    await this.journal.save(r);
    let environment;
    try {
      environment = environmentSchema.safeParse(
        await this.request("/environments", "POST", {
          env: { ...env, LUX_RUN_ID: runId, LUX_ATTEMPT: attempt },
        }),
      );
    } catch (error) {
      if (
        error instanceof APIError &&
        error.status &&
        error.status < 500 &&
        error.status !== 408
      ) {
        r.phase = "rejected";
        await this.journal.save(r);
      }
      throw error;
    }
    ensure(environment.success, "Google returned no environment ID.", 502);
    r.environment = environment.data.id;
    await this.journal.save(r);
    await this.resources?.remember("environment", environment.data.id);
    return r;
  }
  override async create(
    instructions: string,
    tools: Parameters<AgentsAPI["create"]>[1],
    input: string,
    runId: string,
    attempt = "",
    model = "gemini-4-hydrogen",
  ) {
    ensure(
      tools.every((t) => t.type === "function"),
      "Google worker tools must be functions.",
      409,
    );
    const r = await this.prepare(
      instructions,
      tools.map((t) => {
        ensure(t.type === "function", "Function required.");
        return {
          type: "function",
          name: t.name,
          description: t.description,
          parameters: t.parameters,
        };
      }),
      runId,
      attempt,
      model,
    );
    r.phase = "ready";
    await this.journal.save(r);
    return this.normalize(await this.start(r, input));
  }
  override async findAttempt(attempt: string, _since: number) {
    const record = await this.journal.get(googleSessionId(attempt));
    return record?.kind === "session" && record.metadata.lux_attempt === attempt
      ? this.normalize(record as SessionRecord)
      : undefined;
  }
  override async message(id: string, message: string) {
    let r = await this.refresh(await this.session(id));
    ensure(r.phase === "ready", "Google session cannot receive input.", 409);
    if (
      this.active(r.turns.at(-1)) ||
      r.turns.at(-1)?.status === "requires_action"
    ) {
      ensure(r.queued.length < 20, "Google steering queue is full.", 409);
      r.queued.push(message);
      await this.journal.save(r);
    } else r = await this.start(r, message);
  }
  override async result(id: string, action: PendingAction, result: ToolResult) {
    const r = await this.refresh(await this.session(id));
    const current = this.normalize(r);
    const pending = current.required_actions.find(
      (a) => a.type === "function_call" && a.call_id === action.call_id,
    );
    ensure(pending, "Google tool call is no longer pending.", 409);
    const content: unknown[] = [
      { type: "text", text: result.success ? result.output : result.error },
    ];
    for (const image of await this.toolImages(result)) {
      content.push({
        type: "image",
        mime_type: image.mediaType,
        data: image.data,
      });
    }
    r.results[action.call_id] = {
      type: "function_result",
      name: action.name,
      call_id: action.call_id,
      result: content,
      is_error: !result.success,
    };
    await this.journal.save(r);
    if (!this.normalize(r).required_actions.length)
      await this.start(r, Object.values(r.results));
  }
  override async cancel(id: string) {
    const r = await this.refresh(await this.session(id));
    if (r.phase === "closed") return;
    r.queued = [];
    r.cancelRequested = ["starting", "preparing"].includes(r.phase);
    if (
      r.phase === "preparing" &&
      (!r.environment || Date.now() / 1000 - r.created > 180)
    )
      r.phase = r.environment ? "rejected" : "uncertain";
    await this.journal.save(r);
    for (const turn of r.turns) {
      if (this.active(turn) || turn.status === "requires_action") {
        const raw = await this.request(
          "/interactions/" + encodeURIComponent(turn.id) + "/cancel",
          "POST",
          {},
        );
        const next = environmentSchema.safeParse(raw).success
          ? this.valid(raw)
          : this.valid(
              await this.request(
                "/interactions/" + encodeURIComponent(turn.id),
              ),
            );
        Object.assign(turn, next);
      }
    }
    await this.journal.save(r);
  }
  override async browserAccess() {
    return false;
  }
  private turn(r: SessionRecord, t: Interaction): ManagedTurn {
    return {
      id: t.id,
      status: this.active(t)
        ? "in_progress"
        : t.status === "requires_action"
          ? "waiting"
          : t.status === "completed"
            ? "completed"
            : t.status === "cancelled"
              ? "cancelled"
              : "failed",
      created_at: t.created ? Date.parse(t.created) / 1000 : r.created,
      started_at: r.created,
      completed_at: this.active(t) ? null : Date.now() / 1000,
      usage: this.usage({ ...r, turns: [t] }),
      error: ["incomplete", "failed"].includes(t.status)
        ? {
            code: "server_error",
            message:
              t.status === "incomplete"
                ? "Google agent reached its token limit."
                : "Google agent failed.",
          }
        : null,
      inactiveToolTurn: false,
    };
  }
  override async latestTurn(id: string) {
    const r = await this.refresh(await this.session(id));
    const last = r.turns.at(-1);
    return last ? this.turn(r, last) : null;
  }
  override async withTraceSnapshot<T>(id: string, capture: () => Promise<T>) {
    const scope: { current?: TraceSnapshot } = {
      current: { api: this, sessionId: id },
    };
    try {
      return await traceSnapshots.run(scope, capture);
    } finally {
      // Active -> released on success or failure, including child async work.
      scope.current = undefined;
    }
  }
  private traceRecord(id: string) {
    const snapshot = traceSnapshots.getStore()?.current;
    const read = async () => this.refresh(await this.session(id));
    if (snapshot?.api !== this || snapshot.sessionId !== id) return read();
    return (snapshot.record ??= read());
  }
  override async finalAnswer(id: string, turnId: string) {
    const r = await this.refresh(await this.session(id));
    return (r.turns.find((t) => t.id === turnId)?.steps || [])
      .filter((s) => s.type === "model_output")
      .flatMap((s) =>
        (s.content || [])
          .filter((c) => c.type === "text")
          .map((c) => c.text || ""),
      )
      .join("\n");
  }
  private page<T extends { id: string | null }>(
    data: T[],
    params: PageOptions,
  ) {
    if (params.order === "desc") data.reverse();
    const start = params.after
      ? data.findIndex((t) => t.id === params.after) + 1
      : 0;
    ensure(
      !params.after || start > 0,
      "Google history cursor is unavailable.",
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
    const r = await this.traceRecord(id);
    return this.page(
      r.turns.map((t) => this.turn(r, t)),
      params,
    );
  }
  override async listItems(
    id: string,
    params: PageOptions,
    _options: { timeout: number },
  ) {
    const r = await this.traceRecord(id);
    const data: AgentSessionItem[] = r.turns.flatMap((t) =>
      (t.steps || []).map((s, i) => {
        const common = {
          id: t.id + ":" + (s.id || i),
          turn_id: t.id,
          status: "completed",
        };
        return (
          s.type === "model_output"
            ? {
                ...common,
                type: "message",
                role: "assistant",
                phase: "final_answer",
                content: (s.content || []).flatMap((c) =>
                  c.type === "text"
                    ? [{ type: "output_text", text: c.text || "" }]
                    : [],
                ),
              }
            : {
                ...common,
                type: "command_execution",
                name: s.name || s.type,
                command: s.type,
                output: JSON.stringify(s),
              }
        ) as AgentSessionItem;
      }),
    );
    return this.page(data, params);
  }
  override async listDiagnostics(id: string) {
    const r = await this.refresh(await this.session(id));
    return { data: r.turns as unknown[], has_more: false };
  }
  private async vault(id: string) {
    const r = await this.journal.get(id);
    ensure(r?.kind === "vault", "Google credential group is unavailable.", 404);
    return r as Vault;
  }
  override async vaultCreate(input: Parameters<AgentsAPI["vaultCreate"]>[0]) {
    const id =
      GOOGLE_RECORD_PREFIX.vault +
      digest(JSON.stringify(input.metadata)).slice(0, 40);
    const existing = await this.journal.get(id);
    if (existing) return { id, metadata: existing.metadata };
    const r: Vault = {
      id,
      revision: 0,
      kind: "vault",
      metadata: input.metadata,
      credentials: [],
      closed: false,
    };
    await this.journal.save(r);
    return { id, metadata: r.metadata };
  }
  // All of a vault's tokens are in one record, which each save replaces.
  override savesTokensTogether = false;
  override async vaultCredential(
    id: string,
    input: Parameters<AgentsAPI["vaultCredential"]>[1],
  ) {
    const r = await this.vault(id);
    ensure(!r.closed, "Google credential group is closed.", 409);
    const auth = input.auth;
    const credential = "lux-" + digest(id + auth.secret_name).slice(0, 40);
    ensure(
      !r.credentials.some((c) => c.id === credential),
      "Google credential creation is already claimed.",
      409,
    );
    r.credentials.push({
      id: credential,
      variable: auth.secret_name,
      hosts: auth.networking.allowed_hosts,
    });
    await this.journal.save(r);
    await this.request("/credentials", "POST", {
      id: credential,
      type: "environment_variable",
      value: auth.secret_value,
      trusted_domains: auth.networking.allowed_hosts,
      injection_location: "header",
    });
  }
  override async vaultList(input: Parameters<AgentsAPI["vaultList"]>[0]) {
    return {
      data: (await this.journal.list(input.metadata, "vault"))
        .filter((v) => v.kind === "vault")
        .map((v) => ({ id: v.id, metadata: v.metadata })),
      hasNextPage: () => false,
    };
  }
  private async remove(path: string) {
    try {
      await this.request(path, "DELETE");
    } catch (error) {
      if (!(error instanceof APIError) || error.status !== 404) throw error;
    }
  }
  override async vaultDelete(id: string) {
    const r = await this.vault(id);
    await eachTogether(r.credentials, (c) =>
      this.remove("/credentials/" + encodeURIComponent(c.id)),
    );
    r.closed = true;
    await this.journal.save(r);
    return { deleted: true };
  }
  private async upload(environment: string, name: string, content: string) {
    const path =
      "/upload/v1beta/environments/" +
      encodeURIComponent(environment) +
      "/files/mnt/session/uploads/" +
      name +
      "?overwrite=true";
    const begin = await providerFetch(
      "google",
      "https://generativelanguage.googleapis.com" + path,
      {
        method: "PUT",
        redirect: "error",
        headers: {
          "x-goog-api-key": this.key,
          "X-Goog-Upload-Protocol": "resumable",
          "X-Goog-Upload-Command": "start",
          "X-Goog-Upload-Header-Content-Length": String(
            Buffer.byteLength(content),
          ),
          "X-Goog-Upload-Header-Content-Type": "application/octet-stream",
        },
        signal: AbortSignal.timeout(this.timeout),
      },
    );
    ensure(begin.ok, "Google upload could not start.", 502);
    const location = begin.headers.get("x-goog-upload-url");
    ensure(location, "Google upload URL is unavailable.", 502);
    const url = new URL(location);
    ensure(
      url.protocol === "https:" &&
        url.hostname === "generativelanguage.googleapis.com",
      "Google returned an invalid upload destination.",
      502,
    );
    const end = await providerFetch("google", url, {
      method: "POST",
      redirect: "error",
      headers: {
        "x-goog-api-key": this.key,
        "X-Goog-Upload-Offset": "0",
        "X-Goog-Upload-Command": "upload, finalize",
        "content-type": "application/octet-stream",
      },
      body: content,
      signal: AbortSignal.timeout(this.timeout),
    });
    ensure(end.ok, "Google upload did not finish.", 502);
    await end.body?.cancel();
  }
  override async createVanilla(
    ...args: Parameters<AgentsAPI["createVanilla"]>
  ) {
    if (args[6]?.code)
      throw new UnsupportedExecutionPolicy(PRIVATE_MODEL_MESSAGE);
    const request = this.vanillaRequest(...args),
      runtime = managedSandbox(request, true),
      env: Record<string, unknown> = {};
    for (const id of request.vault_ids || []) {
      for (const c of (await this.vault(id)).credentials)
        if (c.variable) env[c.variable] = { credential: c.id };
    }
    // The connections don't depend on each other. Keep their order.
    const connections = await allSettled(
      request.agent.tools.map(async (tool, i) => {
        if (tool.type !== "mcp" || tool.transport?.type !== "http") return [];
        let credential: string | undefined;
        if (tool.transport.authorization) {
          credential = "lux-" + randomUUID();
          await this.resources?.remember("credential", credential);
          await this.request("/credentials", "POST", {
            id: credential,
            type: "bearer_token",
            token: tool.transport.authorization.replace(/^Bearer /, ""),
          });
        }
        return [
          {
            type: "mcp_server",
            name: "luxmcp" + i,
            url: tool.transport.server_url,
            allowed_tools: [{ mode: "auto", tools: tool.allowed_tools }],
            ...(credential ? { credential } : {}),
          },
        ];
      }),
    );
    const tools: unknown[] = [
      { type: "code_execution" },
      ...connections.flat(),
    ];
    const r = await this.prepare(
      runtime.instructions,
      tools,
      args[1],
      args[2],
      args[4] || "gemini-4-hydrogen",
      env,
    );
    try {
      const browserName = "lux-browser-" + r.id.slice(5);
      await this.resources?.remember("browser", browserName);
      const minutes = args[6]?.browserMinutes || 10;
      const timeout = Math.min(
        (Math.min(minutes, 25) + 5) * 60000,
        Math.floor(
          (Math.max(1, this.budgetCents - 5) * 10000000) /
            MANAGED_BROWSER_PRICE.nanos,
        ) * 1000,
      );
      r.browser = await createManagedBrowser(
        browserName,
        request,
        timeout,
        async () => (await this.session(r.id)).phase === "preparing",
      );
      r.budgetCents -= Math.ceil(
        ((timeout / 1000) * MANAGED_BROWSER_PRICE.nanos) / 10000000,
      );
      await this.journal.save(r);
      // The logical session exists before model work. Publish its identity so the
      // same run-bound browser authorization works during managed-agent setup.
      await this.sessionPrepared?.(this.normalize(r));
      const browser = r.browser;
      const credential = "lux-" + randomUUID();
      const saveCredential = async () => {
        await this.resources?.remember("credential", credential);
        await this.request("/credentials", "POST", {
          id: credential,
          type: "bearer_token",
          token: browser.token,
        });
      };
      // The files and the credential don't need the browser to be ready.
      await allSettled([
        activateManagedBrowser(browser, request.environment.env || {}),
        saveCredential(),
        this.upload(r.environment!, "lux-config.json", runtime.config),
        this.upload(r.environment!, "lux-bootstrap.cjs", runtime.bootstrap),
      ]);
      r.tools.push({
        type: "mcp_server",
        name: "luxbrowser",
        url: r.browser.url,
        credential,
        allowed_tools: [
          {
            mode: "auto",
            tools: [
              "browser",
              "http_request",
              "read_evidence",
              "register_cleanup",
              "verify_cleanup",
            ],
          },
        ],
      });
      const latest = await this.session(r.id);
      ensure(latest.phase === "preparing", "Google setup was cancelled.", 409);
      r.revision = latest.revision;
      r.cancelRequested = latest.cancelRequested;
      r.phase = "ready";
      await this.journal.save(r);
      return this.normalize(await this.start(r, args[0]));
    } catch (error) {
      const current = await this.session(r.id);
      if (current.phase === "preparing") {
        current.phase = "rejected";
        await this.journal.save(current);
      }
      throw new UserError(
        "Google managed-agent setup failed. " +
          redact(
            error instanceof Error ? error.message : "Cleanup is pending.",
            [
              this.apiKey,
              process.env.VERCEL_TOKEN || "",
              ...Object.values(request.environment.env || {}),
            ],
          ),
        502,
      );
    }
  }
  override async listArtifacts(id: string) {
    const r = await this.refresh(await this.session(id)),
      turn = r.turns.at(-1);
    ensure(
      turn && !this.active(turn),
      "Google artifacts require a stopped turn.",
      409,
    );
    const page = outputFilesSchema.parse(
      await this.request(
        "/environments/" +
          encodeURIComponent(r.environment!) +
          "/files/workspace/outputs?recursive=true&page_size=1000",
      ),
    );
    const start = turn.created ? Date.parse(turn.created) / 1000 : r.created;
    return {
      data: [
        ...(r.browser
          ? (await managedBrowserArtifacts(r.browser))
              .filter((f) => f.created_at >= start)
              .map((f) => ({
                ...f,
                id: "browser:" + f.path,
                environment_id: r.browser!.name,
                object: "agent.session.artifact" as const,
                session_id: id,
                turn_id: turn.id,
              }))
          : []),
        ...(page.files || [])
          .filter(
            (f) =>
              f.type === "file" &&
              Date.parse(f.modified || f.created || "") / 1000 >= start,
          )
          .map((f) => ({
            id: f.path,
            created_at: Date.parse(f.modified || f.created || "") / 1000,
            environment_id: r.environment!,
            object: "agent.session.artifact" as const,
            path: "/" + f.path.replace(/^\//, ""),
            session_id: id,
            turn_id: turn.id,
            size_bytes: Number(f.size_bytes),
          })),
      ],
      has_more: !!page.next_page_token,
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
    const r = await this.session(id);
    const artifact = (await artifactInventory(this, id, turnId)).data.find(
      (f) => f.session_id === id && f.path === path && f.turn_id === turnId,
    );
    ensure(
      artifact && artifact.size_bytes <= maxBytes,
      "A bounded artifact from the completed turn is required.",
      409,
    );
    if (artifact.id.startsWith("browser:") && r.browser)
      return managedBrowserFile(r.browser, path, maxBytes);
    const response = await this.response(
      "/v1beta/environments/" +
        encodeURIComponent(r.environment!) +
        "/files/" +
        path.slice(1).split("/").map(encodeURIComponent).join("/") +
        "?alt=media",
    );
    ensure(response.body, "Google artifact content is unavailable.", 502);
    const reader = response.body.getReader(),
      chunks: Uint8Array[] = [];
    let size = 0;
    try {
      for (;;) {
        const part = await reader.read();
        if (part.done) break;
        size += part.value.length;
        ensure(size <= maxBytes, "Artifact exceeds the storage limit.", 409);
        chunks.push(part.value);
      }
    } finally {
      await reader.cancel();
    }
    return Buffer.concat(chunks);
  }
  override async delete(id: string) {
    const r = await this.refresh(await this.session(id));
    if (r.phase === "closed") return;
    if (["starting", "uncertain"].includes(r.phase)) {
      if (r.environment)
        await this.remove("/environments/" + encodeURIComponent(r.environment));
      throw new Error(
        "Google interaction start is uncertain. Its sandbox was released; session cleanup requires provider confirmation.",
      );
    }
    ensure(
      r.phase !== "preparing" || r.environment,
      "Google environment creation is uncertain. Cleanup requires provider confirmation.",
      409,
    );
    ensure(
      !r.turns.some((t) => this.active(t)),
      "Stop the Google session before deleting it.",
      409,
    );
    if (r.phase !== "closing") await this.observe?.(this.normalize(r), true);
    r.phase = "closing";
    r.queued = [];
    await this.journal.save(r);
    await eachTogether(r.turns, async (t) => {
      await this.remove("/interactions/" + encodeURIComponent(t.id));
      await this.resources?.closed(t.id);
    });
    if (r.environment) {
      await this.remove("/environments/" + encodeURIComponent(r.environment));
      await this.resources?.closed(r.environment);
    }
    if (r.browser) {
      await stopManagedBrowser(r.browser.name);
      await this.resources?.closed(r.browser.name);
    }
    r.phase = "closed";
    await this.journal.save(r);
  }
  override async cleanupAttempt() {
    const pending = (await this.resources?.pending()) || [];
    const isInteraction = (resource: { kind: string }) =>
      resource.kind === "interaction";
    // An interaction can still use its sandbox and credentials, so stop it first.
    await eachTogether(pending.filter(isInteraction), async ({ id }) => {
      const path = "/interactions/" + encodeURIComponent(id);
      try {
        const current = this.valid(await this.request(path));
        if (this.active(current))
          await this.request(path + "/cancel", "POST", {});
      } catch (error) {
        if (!(error instanceof APIError) || error.status !== 404) throw error;
      }
      await this.remove(path);
      await this.resources?.closed(id);
    });
    await eachTogether(
      pending.filter((resource) => !isInteraction(resource)),
      async ({ kind, id }) => {
        if (kind === "environment")
          await this.remove("/environments/" + encodeURIComponent(id));
        else if (kind === "browser") await stopManagedBrowser(id);
        else if (kind === "credential")
          await this.remove("/credentials/" + encodeURIComponent(id));
        else throw new Error("Unknown Google resource kind.");
        await this.resources?.closed(id);
      },
    );
  }
}
