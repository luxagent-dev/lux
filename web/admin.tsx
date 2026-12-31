"use client";

import { useEffect, useRef, useState } from "react";
import { Button } from "@cloudflare/kumo/components/button";
import { Input } from "@cloudflare/kumo/components/input";
import { Disclosure, NativeSelect } from "./ui.tsx";
import { logSearchSchema } from "../src/operational-log-inputs.ts";
import type {
  operatorLogsStatus,
  searchOperationalLogs,
} from "../src/operator-logs.ts";

type Result = Awaited<ReturnType<typeof searchOperationalLogs>>;
type SearchState =
  | { phase: "idle" }
  | { phase: "loading" }
  | { phase: "failed"; message: string }
  | { phase: "ready"; result: Result };

function eventMessage(event: Record<string, unknown>) {
  if (typeof event.message !== "string") return event;
  try {
    const parsed: unknown = JSON.parse(event.message);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      const merged: Record<string, unknown> = { ...event, ...parsed };
      return merged;
    }
  } catch {
    /* Platform logs can also contain ordinary text. */
  }
  return event;
}

export default function Admin({
  csrf,
  logs,
}: {
  csrf: string;
  logs: ReturnType<typeof operatorLogsStatus>;
}) {
  const [state, setState] = useState<SearchState>({ phase: "idle" });
  const [filters, setFilters] = useState(false);
  const [range, setRange] = useState("15");
  const pending = useRef<AbortController | null>(null);
  const form = useRef<HTMLFormElement>(null);
  const text = useRef<HTMLInputElement>(null);
  useEffect(() => () => pending.current?.abort(), []);
  // Search once when the page opens. The overview links a problem here as
  // ?text=...&minutes=...; use them when they are present.
  const [linked, setLinked] = useState<string | null>(null);
  useEffect(() => {
    const params = new URLSearchParams(location.search);
    const minutes = params.get("minutes");
    if (minutes && ["15", "60", "360", "1440"].includes(minutes))
      setRange(minutes);
    setLinked((params.get("text") || "").slice(0, 200));
  }, []);
  useEffect(() => {
    if (linked === null || !text.current) return;
    text.current.value = linked;
    if (logs.searchConfigured) form.current?.requestSubmit();
    setLinked(null);
  }, [linked, range, logs.searchConfigured]);
  // Idle/ready/failed -> submit -> loading; one request at a time.
  // Loading -> response -> ready, rejection -> failed. Unmount aborts it.
  async function search(form: HTMLFormElement) {
    if (pending.current) return;
    const values = new FormData(form);
    const end =
      range === "custom" ? new Date(String(values.get("end"))) : new Date();
    const start =
      range === "custom"
        ? new Date(String(values.get("start")))
        : new Date(end.getTime() - Number(values.get("minutes")) * 60000);
    if (
      !Number.isFinite(start.getTime()) ||
      !Number.isFinite(end.getTime()) ||
      start >= end ||
      end.getTime() - start.getTime() > 86400000
    ) {
      setState({
        phase: "failed",
        message: "Choose a time range of at most 24 hours.",
      });
      return;
    }
    const input: Record<string, unknown> = {
      start: start.toISOString(),
      end: end.toISOString(),
      limit: Number(values.get("limit") || 100),
    };
    for (const name of [
      "text",
      "level",
      "runId",
      "requestId",
      "service",
      "environment",
    ])
      if (values.get(name)) input[name] = String(values.get(name)).trim();
    const parsed = logSearchSchema.safeParse(input);
    if (!parsed.success) {
      setState({
        phase: "failed",
        message: parsed.error.issues[0]?.message || "Check the search filters.",
      });
      return;
    }
    const controller = new AbortController();
    pending.current = controller;
    setState({ phase: "loading" });
    try {
      const response = await fetch("/api/operator/logs/search", {
        method: "POST",
        headers: { "content-type": "application/json", "x-lux-csrf": csrf },
        body: JSON.stringify(parsed.data),
        signal: AbortSignal.any([
          controller.signal,
          AbortSignal.timeout(10000),
        ]),
      });
      const body = await response.json();
      if (!response.ok) throw Error(body.error || "Log search failed.");
      setState({ phase: "ready", result: body });
    } catch (error) {
      if (controller.signal.aborted) return;
      setState({
        phase: "failed",
        message: error instanceof Error ? error.message : "Log search failed.",
      });
    } finally {
      pending.current = null;
    }
  }
  return (
    <main className="admin-main">
      <div className="admin-heading">
        <h1>Logs</h1>
        <a
          href="/api/operator/logs/open"
          target="_blank"
          rel="noopener noreferrer"
        >
          Open Axiom
        </a>
      </div>
      {!logs.searchConfigured && (
        <p role="status">
          Log search needs an Axiom query token. You can view logs in Axiom.
        </p>
      )}
      <form
        ref={form}
        onSubmit={(event) => {
          event.preventDefault();
          void search(event.currentTarget);
        }}
      >
        <div className="admin-search">
          <label className="admin-text">
            Search text
            <Input ref={text} name="text" type="search" maxLength={200} />
          </label>
          <label>
            Time range
            <NativeSelect
              name="minutes"
              value={range}
              onChange={(event) => setRange(event.target.value)}
            >
              <option value="15">Last 15 minutes</option>
              <option value="60">Last hour</option>
              <option value="360">Last 6 hours</option>
              <option value="1440">Last 24 hours</option>
              <option value="custom">Custom range</option>
            </NativeSelect>
          </label>
          <label>
            Level
            <NativeSelect name="level" defaultValue="">
              <option value="">All levels</option>
              {["debug", "info", "warn", "error"].map((level) => (
                <option key={level} value={level}>
                  {level === "warn"
                    ? "Warning"
                    : level[0]!.toUpperCase() + level.slice(1)}
                </option>
              ))}
            </NativeSelect>
          </label>
          <Button
            type="submit"
            disabled={!logs.searchConfigured || state.phase === "loading"}
          >
            {state.phase === "loading" ? "Searching…" : "Search logs"}
          </Button>
          <Button
            type="button"
            variant="secondary"
            aria-expanded={filters}
            aria-controls="admin-filters"
            onClick={() => setFilters(!filters)}
          >
            Filters
          </Button>
        </div>
        {range === "custom" && (
          <div className="admin-filters admin-time-range">
            <label>
              Start time
              <Input name="start" type="datetime-local" required />
            </label>
            <label>
              End time
              <Input name="end" type="datetime-local" required />
            </label>
          </div>
        )}
        <div id="admin-filters" className="admin-filters" hidden={!filters}>
          <label>
            Run ID
            <Input name="runId" />
          </label>
          <label>
            Request ID
            <Input name="requestId" />
          </label>
          <label>
            Service
            <Input name="service" maxLength={80} />
          </label>
          <label>
            Environment
            <NativeSelect name="environment" defaultValue="">
              <option value="">All environments</option>
              {["production", "preview", "development", "local"].map(
                (value) => (
                  <option key={value} value={value}>
                    {value[0]!.toUpperCase() + value.slice(1)}
                  </option>
                ),
              )}
            </NativeSelect>
          </label>
          <label>
            Results
            <NativeSelect name="limit" defaultValue="100">
              <option value="50">50</option>
              <option value="100">100</option>
              <option value="200">200</option>
            </NativeSelect>
          </label>
        </div>
      </form>
      <section
        className="admin-results"
        aria-label="Log results"
        aria-busy={state.phase === "loading"}
      >
        {state.phase === "failed" && <p role="alert">{state.message}</p>}
        {state.phase === "ready" && (
          <>
            <p role="status">
              {state.result.partial
                ? "Results are incomplete. Narrow the search or open Axiom."
                : state.result.limitReached
                  ? "Result limit reached. Narrow the search or open Axiom."
                  : state.result.events.length === 0
                    ? "No logs found."
                    : `${state.result.events.length} ${state.result.events.length === 1 ? "event" : "events"}`}
            </p>
            {state.result.events.map((raw, index) => {
              const event = eventMessage(raw);
              const message =
                typeof event.message === "string" ? event.message : "Log event";
              return (
                <Disclosure
                  key={`${index}-${String(raw._time || "")}`}
                  className="admin-event"
                  label={
                    <>
                      <span className="admin-event-message">{message}</span>
                      <span className="admin-event-meta">
                        {[event.level, event.service, raw._time]
                          .filter((value) => typeof value === "string")
                          .join(" · ")}
                      </span>
                    </>
                  }
                >
                  <pre>{JSON.stringify(event, null, 2)}</pre>
                </Disclosure>
              );
            })}
          </>
        )}
      </section>
    </main>
  );
}
