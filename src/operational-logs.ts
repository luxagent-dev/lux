import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { redact } from "./domain.ts";

export type LogLevel = "debug" | "info" | "warn" | "error";
export interface LogContext {
  owner?: string;
  runId?: string;
  requestId?: string;
  attemptId?: string;
  machineId?: string;
  evidenceId?: string;
  sessionId?: string;
  traceId?: string;
  spanId?: string;
  service?: string;
  method?: string;
}
const context = new AsyncLocalStorage<LogContext>();
export const currentLogContext = () => context.getStore();
export function withLogContext<T>(fields: LogContext, work: () => T): T {
  const previous = context.getStore();
  const next = { ...previous, ...fields };
  if (fields.runId && fields.runId !== previous?.runId) {
    next.traceId = fields.traceId || fields.runId.replaceAll("-", "");
    next.spanId = fields.spanId;
  }
  return context.run(next, work);
}

// One shared redaction boundary for stdout, direct export, and worker forwarding.
// Bodies and agent content belong in the separately authorized evidence store.
export function logDetail(value: unknown, depth = 0): unknown {
  if (depth > 4) return "[truncated]";
  if (value instanceof Error)
    return {
      name: logDetail(value.name),
      message: logDetail(value.message),
      stack: logDetail(value.stack),
      ...(value.cause ? { cause: logDetail(value.cause, depth + 1) } : {}),
    };
  if (typeof value === "string")
    return redact(value)
      .replace(/https?:\/\/[^\s"<>]+/gi, (text) => {
        try {
          const url = new URL(text);
          return `${url.origin}${url.pathname}${url.search ? "?[redacted]" : ""}`;
        } catch {
          return "[redacted URL]";
        }
      })
      .replace(
        /\b(?:sk-[A-Za-z0-9_-]{8,}|lux_(?:oauth_)?[A-Za-z0-9_-]{30,})\b/g,
        "[redacted]",
      )
      .slice(0, 6000);
  if (value === null || typeof value === "boolean") return value;
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (Array.isArray(value))
    return value.slice(0, 16).map((v) => logDetail(v, depth + 1));
  if (value && typeof value === "object")
    return Object.fromEntries(
      Object.entries(value)
        .slice(0, 24)
        .map(([key, item]) => [
          key.slice(0, 64),
          /body|prompt|instructions|headers|password|secret|token|authorization|cookie|credential|api.?key/i.test(
            key,
          )
            ? "[redacted]"
            : logDetail(item, depth + 1),
        ]),
    );
  return undefined;
}
export interface LogEvent extends LogContext {
  _time: string;
  id: string;
  level: LogLevel;
  event: string;
  message: string;
  environment: string;
  deployment?: string;
  projectId?: string;
  detail?: unknown;
  error?: unknown;
  dropped?: number;
}
interface Options {
  write?: (line: string, level: LogLevel) => void;
  now?: () => number;
  maxEventsPerMinute?: number;
  maxBytesPerMinute?: number;
  endpoint?: string;
  token?: string;
}
const ceiling = (value: number | undefined, fallback: number, max: number) =>
  Number.isFinite(value) && value! >= 0
    ? Math.min(Math.floor(value!), max)
    : fallback;
// Inside the total budget, the last 10% is for errors and the 10% before it is
// for warnings too, including at very small limits. Routine traffic cannot
// consume either reserve.
const share = (level: LogLevel) =>
  level === "error" ? 1 : level === "warn" ? 0.9 : 0.8;
export class OperationalLogger {
  private options: Options;
  private now: () => number;
  private write: (line: string, level: LogLevel) => void;
  private queue: LogEvent[] = [];
  private queuedBytes = 0;
  private window: number;
  private used = 0;
  private bytes = 0;
  private lost: Partial<Record<LogLevel, number>> = {};
  private accepted = 0;
  private dropped = 0;
  private exportFailed = 0;
  private state: "stdout" | "direct" | "forwarded" | "invalid" = "stdout";
  private forwarding?: (
    events: LogEvent[],
    signal: AbortSignal,
  ) => Promise<void>;
  private flushing?: Promise<void>;
  private timer?: ReturnType<typeof setTimeout>;
  // active -> closing on close (reject new events, drain snapshot) -> closed.
  // A flush during active shares the current drain; arrivals get the next batch.
  private lifecycle: "active" | "closing" | "closed" = "active";
  constructor(options: Options = {}) {
    this.options = options;
    this.now = options.now || Date.now;
    this.window = this.now();
    this.write =
      options.write ||
      ((line, level) => {
        if (level === "error") console.error(line);
        else if (level === "warn") console.warn(line);
        else console.log(line);
      });
    if (options.endpoint) {
      try {
        const url = new URL(options.endpoint);
        const local =
          url.protocol === "http:" &&
          ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
        if (
          (!local && url.protocol !== "https:") ||
          url.username ||
          url.password ||
          url.search ||
          url.hash ||
          !options.token
        )
          throw Error();
        this.state = "direct";
      } catch {
        this.state = "invalid";
      }
    }
  }
  forward(send: (events: LogEvent[], signal: AbortSignal) => Promise<void>) {
    this.forwarding = send;
    this.state = "forwarded";
  }
  status() {
    return {
      state: this.state,
      accepted: this.accepted,
      dropped: this.dropped,
      exportFailed: this.exportFailed,
      queued: this.queue.length,
    };
  }
  emit(level: LogLevel, message: string, detail?: unknown) {
    // Logging is best effort and must never change the application result.
    try {
      if (this.lifecycle !== "active") {
        this.drop(level);
        return;
      }
      const levels = { debug: 0, info: 1, warn: 2, error: 3 };
      const minimum =
        levels[process.env.LUX_LOG_LEVEL as LogLevel] ?? levels.info;
      if (levels[level] < minimum) return;
      const now = this.now();
      if (now - this.window >= 60000) {
        this.window = now;
        this.used = 0;
        this.bytes = 0;
        const lost = this.lost;
        const dropped = Object.values(lost).reduce((sum, n) => sum + n, 0);
        if (dropped) {
          // Say what was lost: routine lines alone hide nothing important.
          const summary = this.record("warn", "logs.dropped", {
            dropped,
            levels: lost,
          });
          if (this.admits(summary)) {
            this.lost = {};
            this.output(summary, dropped);
          }
        }
      }
      const event = this.record(level, message, detail);
      // Vercel drains truncate large individual entries. Keep each line below 4 KB.
      if (Buffer.byteLength(JSON.stringify(event)) > 3500) {
        event.detail = { truncated: true };
        if (event.error) {
          const error = event.error as {
            name?: string;
            message?: string;
            stack?: string;
          };
          event.error = {
            name: error.name?.slice(0, 80),
            message: Buffer.from(error.message || "")
              .subarray(0, 512)
              .toString(),
            stack: Buffer.from(error.stack || "")
              .subarray(0, 1400)
              .toString(),
            truncated: true,
          };
        }
        event.message = Buffer.from(event.message).subarray(0, 512).toString();
      }
      if (!this.admits(event)) {
        this.drop(level);
        return;
      }
      this.output(event);
    } catch {
      this.drop(level);
    }
  }
  private admits(event: LogEvent) {
    const fraction = share(event.level);
    const size = Buffer.byteLength(JSON.stringify(event));
    return (
      size <= 3500 &&
      this.used <
        Math.floor(
          ceiling(this.options.maxEventsPerMinute, 1000, 1000) * fraction,
        ) &&
      this.bytes + size <=
        Math.floor(
          ceiling(this.options.maxBytesPerMinute, 262144, 1048576) * fraction,
        )
    );
  }
  private record(level: LogLevel, message: string, detail?: unknown): LogEvent {
    // Preserve a stack prefix when metadata or forwarded errors exceed a line.
    let error: unknown;
    if (detail instanceof Error) {
      error = detail;
      detail = undefined;
    } else if (Array.isArray(detail)) {
      error = detail.find((item) => item instanceof Error);
      if (error) detail = detail.filter((item) => !(item instanceof Error));
    } else if (detail && typeof detail === "object" && "error" in detail) {
      const { error: cause, ...fields } = detail;
      error = cause;
      detail = fields;
    }
    const fields = Object.fromEntries(
      Object.entries(context.getStore() || {}).filter(
        ([, v]) => typeof v === "string" && /^[A-Za-z0-9_:.-]{1,160}$/.test(v),
      ),
    );
    return {
      _time: new Date(this.now()).toISOString(),
      id: randomUUID(),
      level,
      event: message === "logs.dropped" ? message : "application.log",
      message: String(logDetail(message)),
      service: process.env.LUX_LOG_SERVICE || "lux-control",
      environment:
        process.env.LUX_RUNTIME === "local"
          ? "local"
          : process.env.VERCEL_ENV || process.env.NODE_ENV || "development",
      ...(process.env.VERCEL_PROJECT_ID || process.env.LUX_LOG_PROJECT_ID
        ? {
            projectId:
              process.env.VERCEL_PROJECT_ID || process.env.LUX_LOG_PROJECT_ID,
          }
        : {}),
      ...(process.env.VERCEL_GIT_COMMIT_SHA
        ? { deployment: process.env.VERCEL_GIT_COMMIT_SHA.slice(0, 40) }
        : {}),
      ...fields,
      ...(error === undefined ? {} : { error: logDetail(error) }),
      ...(detail === undefined ? {} : { detail: logDetail(detail) }),
    };
  }
  private drop(level: LogLevel) {
    this.dropped++;
    this.lost[level] = (this.lost[level] || 0) + 1;
  }
  private output(event: LogEvent, dropped?: number) {
    if (dropped !== undefined) event.dropped = dropped;
    const line = JSON.stringify(event);
    this.used++;
    this.bytes += Buffer.byteLength(line);
    this.accepted++;
    this.write(line, event.level);
    if (this.state !== "direct" && !this.forwarding) return;
    if (
      this.queue.length >= Math.floor(256 * share(event.level)) ||
      this.queuedBytes + Buffer.byteLength(line) >
        Math.floor(262144 * share(event.level))
    ) {
      this.drop(event.level);
      return;
    }
    this.queue.push(event);
    this.queuedBytes += Buffer.byteLength(line);
    if (!this.timer)
      this.timer = setTimeout(() => {
        this.timer = undefined;
        void this.flush();
      }, 1000).unref();
  }
  flush(): Promise<void> {
    if (this.flushing) return this.flushing;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
    this.flushing = this.drain().finally(() => {
      this.flushing = undefined;
      if (this.lifecycle === "active" && this.queue.length && !this.timer)
        this.timer = setTimeout(() => {
          this.timer = undefined;
          void this.flush();
        }, 1000).unref();
    });
    return this.flushing;
  }
  private async drain() {
    const deadline = AbortSignal.timeout(3000);
    // Drain only the snapshot. Continuous arrivals cannot extend a serverless flush.
    let remaining = this.queue.length;
    while (remaining > 0) {
      const batch = this.queue.splice(0, Math.min(32, remaining));
      remaining -= batch.length;
      this.queuedBytes -= batch.reduce(
        (n, event) => n + Buffer.byteLength(JSON.stringify(event)),
        0,
      );
      try {
        if (deadline.aborted) throw Error();
        if (this.forwarding)
          await this.forwarding(
            batch,
            AbortSignal.any([deadline, AbortSignal.timeout(1000)]),
          );
        else {
          const response = await fetch(this.options.endpoint!, {
            method: "POST",
            redirect: "error",
            signal: AbortSignal.any([deadline, AbortSignal.timeout(1000)]),
            headers: {
              "Content-Type": "application/json",
              Authorization: `Bearer ${this.options.token}`,
            },
            body: JSON.stringify(batch),
          });
          if (!response.ok) {
            await response.body?.cancel();
            throw Error();
          }
          const result = (await response.json()) as { failed?: number };
          if (result.failed) throw Error();
        }
      } catch {
        this.exportFailed += batch.length;
        for (const event of batch) this.drop(event.level);
      }
    }
  }
  async close() {
    this.lifecycle = "closing";
    await this.flush();
    if (this.timer) clearTimeout(this.timer);
    this.lifecycle = "closed";
  }
}
let logger: OperationalLogger | undefined;
export function operationalLogs() {
  return (logger ||= new OperationalLogger({
    // Vercel stdout already goes through its drain. Never ingest it twice.
    endpoint: process.env.VERCEL
      ? undefined
      : process.env.LUX_LOG_INGEST_ENDPOINT,
    token: process.env.AXIOM_LOG_TOKEN,
    maxEventsPerMinute: Number(
      process.env.LUX_LOG_MAX_EVENTS_PER_MINUTE || 1000,
    ),
    maxBytesPerMinute: Number(
      process.env.LUX_LOG_MAX_BYTES_PER_MINUTE || 262144,
    ),
  }));
}
let errorCount = 0;
// Errors logged by this process. Work that failed must be tried again soon, so
// the dispatcher compares this count before and after a tick.
export function loggedErrors() {
  return errorCount;
}
// An error that a request will log on its one line when it finishes still
// counts now, while the work that failed is running.
export function countDeferredError() {
  errorCount++;
}
export const log = Object.fromEntries(
  (["debug", "info", "warn", "error"] as const).map((level) => [
    level,
    (message: string, ...details: unknown[]) => {
      if (level === "error") errorCount++;
      operationalLogs().emit(
        level,
        message,
        details.length === 1
          ? details[0]
          : details.length
            ? details
            : undefined,
      );
    },
  ]),
) as Record<LogLevel, (message: string, ...details: unknown[]) => void>;
export const flushLogs = () => operationalLogs().flush();
