import { log, withLogContext, flushLogs } from "./operational-logs.ts";
import { httpFailure } from "./http-errors.ts";
import { AsyncLocalStorage } from "node:async_hooks";
import { createHash } from "node:crypto";
import {
  ROOT_CONTEXT,
  SpanStatusCode,
  TraceFlags,
  trace,
} from "@opentelemetry/api";
import type { Attributes, Context, Span } from "@opentelemetry/api";
import {
  BasicTracerProvider,
  BatchSpanProcessor,
} from "@opentelemetry/sdk-trace-base";
import type {
  ReadableSpan,
  SpanProcessor,
} from "@opentelemetry/sdk-trace-base";
import { resourceFromAttributes } from "@opentelemetry/resources";
import { OTLPTraceExporter } from "@opentelemetry/exporter-trace-otlp-http";

export type Operation =
  | "http.request"
  | "api.request"
  | "mcp.tool"
  | "dispatch"
  | "worker.rpc"
  | "worker.create"
  | "worker.inspect"
  | "worker.destroy"
  | "run.cost"
  | "run.state"
  | "provider.request"
  | "evidence.save"
  | "db.query";
export interface TelemetryAttributes {
  runId?: string;
  attemptId?: string;
  sessionId?: string;
  requestId?: string;
  evidenceId?: string;
  machineId?: string;
  state?: string;
  phase?: string;
  operation?: string;
  method?: string;
  status?: number;
  count?: number;
  estimatedMicros?: number;
  inputTokens?: number;
  outputTokens?: number;
  costStatus?: "pending" | "incomplete" | "estimated";
  missingUsageCount?: number;
}
interface Options {
  endpoint?: string;
  token?: string;
  dataset?: string;
  successSampleRate?: number;
  maxSpansPerMinute?: number;
}
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
const identifier = /^[a-zA-Z0-9_-]{1,128}$/;
const states = new Set([
  "queued",
  "launching",
  "active",
  "retiring",
  "retired",
  "running",
  "verifying",
  "cleaning",
  "pausing",
  "paused",
  "blocked",
  "stopping",
  "stopped",
  "completed",
  "failed",
]);
function safeAttributes(input: TelemetryAttributes): Attributes {
  const result: Attributes = {};
  for (const key of ["runId", "attemptId", "requestId", "evidenceId"] as const)
    if (input[key] && uuid.test(input[key]))
      result[`lux.${key.replace(/Id$/, ".id")}`] = input[key];
  for (const key of ["sessionId", "machineId"] as const)
    if (input[key] && identifier.test(input[key]))
      result[`lux.${key.replace(/Id$/, ".id")}`] = input[key];
  if (input.state && states.has(input.state)) result["lux.state"] = input.state;
  if (["explore", "verify", "cleanup"].includes(input.phase || ""))
    result["lux.phase"] = input.phase;
  if (
    input.costStatus &&
    ["pending", "incomplete", "estimated"].includes(input.costStatus)
  )
    result["lux.cost.status"] = input.costStatus;
  // Operations are fixed names, never SQL, paths, URLs, or customer tool names.
  if (
    input.operation &&
    /^(GET|POST|PUT|DELETE|PATCH|SELECT|INSERT|UPDATE|BEGIN|COMMIT|ROLLBACK|bootstrap|heartbeat|failure|ack|store|provider|repair|create|retrieve|cancel|delete|latestTurn|result|findAttempt|createVanilla|input|items|turns)$/.test(
      input.operation,
    )
  )
    result["lux.operation"] = input.operation;
  if (
    input.method &&
    /^(GET|POST|PUT|DELETE|PATCH|HEAD|OPTIONS)$/.test(input.method)
  )
    result["http.request.method"] = input.method;
  for (const [key, attribute] of Object.entries({
    status: "http.response.status_code",
    count: "lux.count",
    estimatedMicros: "lux.cost.estimated_usd_micros",
    inputTokens: "gen_ai.usage.input_tokens",
    outputTokens: "gen_ai.usage.output_tokens",
    missingUsageCount: "lux.cost.missing_sources",
  }) as [keyof TelemetryAttributes, string][])
    if (
      typeof input[key] === "number" &&
      Number.isSafeInteger(input[key]) &&
      Number(input[key]) >= 0
    )
      result[attribute] = input[key];
  return result;
}
const bounded = (value: number | undefined, fallback: number, max: number) =>
  Number.isFinite(value) && value! >= 0 ? Math.min(value!, max) : fallback;

// Export sampling happens after completion so failures survive routine sampling.
// The hard admission limit applies to failures too: telemetry cannot grow without bound.
class LimitedProcessor implements SpanProcessor {
  accepted = 0;
  dropped = 0;
  private window = Date.now();
  private used = 0;
  private batch: BatchSpanProcessor;
  private rate: number;
  private limit: number;
  constructor(batch: BatchSpanProcessor, rate: number, limit: number) {
    this.batch = batch;
    this.rate = rate;
    this.limit = limit;
  }
  onStart(_span: Span, _context: Context) {}
  onEnd(span: ReadableSpan) {
    if (Date.now() - this.window >= 60000) {
      this.window = Date.now();
      this.used = 0;
    }
    const sample =
      parseInt(span.spanContext().spanId.slice(0, 8), 16) / 0x100000000;
    if (
      (span.status.code !== SpanStatusCode.ERROR && sample >= this.rate) ||
      this.used >= this.limit
    ) {
      this.dropped++;
      return;
    }
    this.used++;
    this.accepted++;
    this.batch.onEnd(span);
  }
  forceFlush() {
    return this.batch.forceFlush();
  }
  shutdown() {
    return this.batch.shutdown();
  }
}

export class Telemetry {
  private context = new AsyncLocalStorage<{ span: Span; runId?: string }>();
  private provider?: BasicTracerProvider;
  private processor?: LimitedProcessor;
  private configuration: "disabled" | "enabled" | "invalid" = "disabled";
  constructor(options: Options = {}) {
    if (!options.endpoint) return;
    try {
      const url = new URL(options.endpoint);
      const local =
        url.protocol === "http:" &&
        ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname);
      if (
        (url.protocol !== "https:" && !local) ||
        url.username ||
        url.password ||
        url.search ||
        url.hash
      )
        throw Error();
      if (!local && (!options.token || !options.dataset)) return;
      if (options.dataset && !/^[a-zA-Z0-9_-]{1,128}$/.test(options.dataset))
        throw Error();
      const exporter = new OTLPTraceExporter({
        url: url.toString(),
        timeoutMillis: 1000,
        concurrencyLimit: 1,
        headers: {
          ...(options.token
            ? { Authorization: `Bearer ${options.token}` }
            : {}),
          ...(options.dataset ? { "X-Axiom-Dataset": options.dataset } : {}),
        },
      });
      this.processor = new LimitedProcessor(
        new BatchSpanProcessor(exporter, {
          maxQueueSize: 256,
          maxExportBatchSize: 32,
          scheduledDelayMillis: 5000,
          exportTimeoutMillis: 1500,
        }),
        bounded(options.successSampleRate, 0.1, 1),
        Math.floor(bounded(options.maxSpansPerMinute, 1000, 1000)),
      );
      const commit = process.env.VERCEL_GIT_COMMIT_SHA;
      this.provider = new BasicTracerProvider({
        resource: resourceFromAttributes({
          "service.name": "lux",
          "deployment.environment.name":
            process.env.LUX_RUNTIME === "local"
              ? "local"
              : process.env.VERCEL_ENV === "production"
                ? "production"
                : "development",
          ...(commit && /^[a-f0-9]{40}$/.test(commit)
            ? { "service.version": commit }
            : {}),
        }),
        spanLimits: {
          attributeCountLimit: 24,
          attributeValueLengthLimit: 128,
          eventCountLimit: 0,
          linkCountLimit: 0,
        },
        spanProcessors: [this.processor],
      });
      this.configuration = "enabled";
    } catch {
      this.configuration = "invalid";
    }
  }
  status() {
    return {
      state: this.configuration,
      accepted: this.processor?.accepted || 0,
      dropped: this.processor?.dropped || 0,
    };
  }
  annotate(attributes: TelemetryAttributes) {
    this.context.getStore()?.span.setAttributes(safeAttributes(attributes));
  }
  async observe<T>(
    name: Operation,
    attributes: TelemetryAttributes,
    work: () => Promise<T>,
  ): Promise<T> {
    const started = performance.now();
    const requestOperation = [
      "http.request",
      "api.request",
      "mcp.tool",
      "worker.rpc",
    ].includes(name);
    const execute = async () => {
      try {
        const result = await work();
        const failed =
          (result instanceof Response && result.status >= 500) ||
          (name === "run.state" &&
            ["failed", "blocked"].includes(attributes.state || ""));
        const level = failed
          ? "error"
          : result instanceof Response && result.status >= 400
            ? "warn"
            : ["db.query", "worker.inspect", "run.cost"].includes(name) ||
                (name === "worker.rpc" && attributes.operation === "heartbeat")
              ? "debug"
              : "info";
        log[level](name, {
          ...safeAttributes(attributes),
          durationMs: Math.round(performance.now() - started),
          ...(result instanceof Response ? { status: result.status } : {}),
        });
        return result;
      } catch (error) {
        const status = requestOperation ? httpFailure(error).status : undefined;
        log[status !== undefined && status < 500 ? "warn" : "error"](name, {
          ...safeAttributes(attributes),
          durationMs: Math.round(performance.now() - started),
          ...(status === undefined ? {} : { status }),
          error,
        });
        throw error;
      }
    };
    const fields = Object.fromEntries(
      Object.entries(attributes).filter(([key]) =>
        [
          "runId",
          "requestId",
          "attemptId",
          "machineId",
          "sessionId",
          "evidenceId",
        ].includes(key),
      ),
    );
    if (!this.provider) return withLogContext(fields, execute);
    const current = this.context.getStore();
    const runId =
      attributes.runId && uuid.test(attributes.runId)
        ? attributes.runId
        : current?.runId;
    let parent = ROOT_CONTEXT;
    if (current && (!runId || runId === current.runId))
      parent = trace.setSpan(parent, current.span);
    else if (runId)
      parent = trace.setSpanContext(parent, {
        traceId: runId.replaceAll("-", ""),
        spanId: createHash("sha256")
          .update(`run:${runId}`)
          .digest("hex")
          .slice(0, 16),
        traceFlags: TraceFlags.SAMPLED,
      });
    const span = this.provider
      .getTracer("lux.operations", "1")
      .startSpan(
        name,
        { attributes: safeAttributes({ ...attributes, runId }) },
        parent,
      );
    if (
      name === "run.state" &&
      ["failed", "blocked"].includes(attributes.state || "")
    )
      span.setStatus({ code: SpanStatusCode.ERROR });
    return withLogContext({ ...fields, ...span.spanContext() }, () =>
      this.context.run({ span, runId }, async () => {
        try {
          const result = await execute();
          if (result instanceof Response) {
            span.setAttribute("http.response.status_code", result.status);
            if (result.status >= 500)
              span.setStatus({ code: SpanStatusCode.ERROR });
          }
          return result;
        } catch (error) {
          // Exception messages, stack traces and customer content are never exported.
          const status = requestOperation
            ? httpFailure(error).status
            : undefined;
          if (status !== undefined)
            span.setAttribute("http.response.status_code", status);
          if (status === undefined || status >= 500) {
            span.setStatus({ code: SpanStatusCode.ERROR });
            span.setAttribute("error.type", "operation_failed");
          }
          throw error;
        } finally {
          span.end();
        }
      }),
    );
  }
  async flush() {
    try {
      await this.provider?.forceFlush();
    } catch {
      // Telemetry export must never fail the request it describes.
    }
  }
  async shutdown() {
    try {
      await this.provider?.shutdown();
    } catch {
      // Telemetry export must never fail the request it describes.
    }
  }
}
let telemetry: Telemetry | undefined;
export function operationalTelemetry() {
  return (telemetry ||= new Telemetry({
    endpoint: process.env.LUX_OTLP_ENDPOINT,
    token: process.env.AXIOM_TOKEN,
    dataset: process.env.AXIOM_DATASET,
    successSampleRate:
      process.env.LUX_TELEMETRY_SAMPLE_RATE === undefined
        ? undefined
        : Number(process.env.LUX_TELEMETRY_SAMPLE_RATE),
    maxSpansPerMinute:
      process.env.LUX_TELEMETRY_MAX_SPANS_PER_MINUTE === undefined
        ? undefined
        : Number(process.env.LUX_TELEMETRY_MAX_SPANS_PER_MINUTE),
  }));
}
export const observe = <T>(
  name: Operation,
  attributes: TelemetryAttributes,
  work: () => Promise<T>,
) => operationalTelemetry().observe(name, attributes, work);
export const annotateTelemetry = (attributes: TelemetryAttributes) =>
  operationalTelemetry().annotate(attributes);
export const flushTelemetry = async () => {
  await Promise.allSettled([operationalTelemetry().flush(), flushLogs()]);
};
