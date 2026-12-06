import type { BrowserDiagnostic } from "../src/browser-diagnostic-inputs.ts";

let started = false;
let windowStart = 0;
let windowCount = 0;
let pageCount = 0;
let inFlight = 0;
const seen = new Set<string>();

function bundleFrame(file: string, line = 0, column = 0) {
  try {
    const url = new URL(file, location.origin);
    if (
      url.origin !== location.origin ||
      !/^\/(?:_next\/static\/|chunks\/)[A-Za-z0-9_./-]+\.(?:js|css)$|^\/app\.js$/.test(
        url.pathname,
      )
    )
      return;
    return {
      file: url.pathname.slice(0, 200),
      line: Math.min(10000000, Math.max(0, line)),
      column: Math.min(10000000, Math.max(0, column)),
    };
  } catch {
    // Frames without a parseable URL have no source location.
  }
}

// Each candidate is either skipped or sent once. Sending ends in delivered or
// discarded; no queue, persistent browser storage, polling, or retry loop.
export function reportBrowserError(
  error: unknown,
  kind: BrowserDiagnostic["kind"],
  input: {
    file?: string;
    line?: number;
    column?: number;
    failedRequestId?: string;
  } = {},
) {
  try {
    if (typeof window === "undefined") return;
    const value =
      error && typeof error === "object"
        ? (error as { name?: unknown; message?: unknown; stack?: unknown })
        : undefined;
    const name = typeof value?.name === "string" ? value.name : "Unknown";
    const errorType = [
      "Error",
      "TypeError",
      "RangeError",
      "ReferenceError",
      "SyntaxError",
      "URIError",
      "AggregateError",
    ].includes(name)
      ? (name as BrowserDiagnostic["errorType"])
      : "Unknown";
    const text =
      typeof value?.message === "string" ? value.message.slice(0, 6000) : "";
    const reason: BrowserDiagnostic["reason"] =
      kind === "resource" ||
      /ChunkLoadError|Loading chunk|dynamically imported module/i.test(text)
        ? "chunk_load"
        : kind === "request"
          ? "network"
          : /Cannot read properties|undefined is not an object|null is not an object/i.test(
                text,
              )
            ? "undefined_property"
            : /not a function/i.test(text)
              ? "not_callable"
              : /not defined/i.test(text)
                ? "undefined_variable"
                : errorType === "SyntaxError"
                  ? "invalid_syntax"
                  : "unknown";
    const frames: BrowserDiagnostic["frames"] = [];
    for (const match of (typeof value?.stack === "string" ? value.stack : "")
      .slice(0, 10000)
      .matchAll(/(https?:\/\/[^\s)]+):(\d+):(\d+)/g)) {
      const frame = bundleFrame(match[1]!, Number(match[2]), Number(match[3]));
      if (frame) frames.push(frame);
      if (frames.length === 10) break;
    }
    if (!frames.length && input.file) {
      const frame = bundleFrame(input.file, input.line, input.column);
      if (frame) frames.push(frame);
    }
    const path = location.pathname;
    const view: BrowserDiagnostic["view"] =
      path === "/"
        ? "workspace"
        : path.startsWith("/reviews")
          ? "reviews"
          : path.startsWith("/sign-in")
            ? "sign-in"
            : path.startsWith("/sign-up")
              ? "sign-up"
              : "other";
    const build = process.env.LUX_BUILD_SOURCE_SHA || "local";
    const report: BrowserDiagnostic = {
      kind,
      errorType,
      reason,
      frames,
      view,
      release: /^[a-f0-9]{40}$/.test(build) ? build : "local",
      ...(input.failedRequestId && /^[a-f0-9-]{36}$/.test(input.failedRequestId)
        ? { failedRequestId: input.failedRequestId }
        : {}),
    };
    const key = JSON.stringify(report);
    const now = Date.now();
    if (now - windowStart >= 60000) {
      windowStart = now;
      windowCount = 0;
    }
    if (seen.has(key) || pageCount >= 50 || windowCount >= 10 || inFlight >= 2)
      return;
    seen.add(key);
    pageCount++;
    windowCount++;
    inFlight++;
    void fetch("/api/diagnostics/browser", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      credentials: "same-origin",
      cache: "no-store",
      keepalive: true,
      signal: AbortSignal.timeout(3000),
      body: key,
    })
      .then((response) => response.body?.cancel())
      .catch(() => {})
      .finally(() => {
        inFlight--;
      });
  } catch {
    /* Error reporting must never change the original operation. */
  }
}

export function startBrowserDiagnostics() {
  if (started || typeof window === "undefined") return;
  started = true;
  window.addEventListener(
    "error",
    (event) => {
      const target = event.target;
      if (
        target instanceof HTMLScriptElement ||
        target instanceof HTMLLinkElement
      ) {
        reportBrowserError(undefined, "resource", {
          file: target instanceof HTMLScriptElement ? target.src : target.href,
        });
      } else if (event instanceof ErrorEvent) {
        reportBrowserError(event.error, "uncaught", {
          file: event.filename,
          line: event.lineno,
          column: event.colno,
        });
      }
    },
    true,
  );
  window.addEventListener("unhandledrejection", (event) =>
    reportBrowserError(event.reason, "unhandled_rejection"),
  );
}
