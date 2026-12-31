"use client";

import { useEffect, useRef, useState } from "react";
import { Button, LinkButton } from "./arc/button.tsx";
import { Select } from "./arc/select.tsx";
import { FilterIcon, OpenIcon, SearchIcon } from "./icons.tsx";
import { Input } from "./arc/field.tsx";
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
  const [level, setLevel] = useState("");
  const pending = useRef<AbortController | null>(null);
  const form = useRef<HTMLFormElement>(null);
  const text = useRef<HTMLInputElement>(null);
  useEffect(() => () => pending.current?.abort(), []);
  // Search once when the page opens. The overview links a problem here as
  // ?text=...&minutes=... or &start=...&end=...; use them when present.
  const [bounds, setBounds] = useState<{ start: string; end: string }>();
  const [linked, setLinked] = useState<string | null>(null);
  useEffect(() => {
    const params = new URLSearchParams(location.search);
    const minutes = params.get("minutes");
    if (minutes && ["15", "60", "360", "1440"].includes(minutes))
      setRange(minutes);
    const start = params.get("start"),
      end = params.get("end");
    if (start && end && logSearchSchema.safeParse({ start, end }).success) {
      setRange("custom");
      setBounds({ start, end });
    }
    setLinked((params.get("text") || "").slice(0, 200));
  }, []);
  useEffect(() => {
    if (linked === null || !text.current) return;
    text.current.value = linked;
    if (logs.searchConfigured) form.current?.requestSubmit();
    setLinked(null);
  }, [linked, range, logs.searchConfigured]);
  function localDate(iso?: string) {
    if (!iso) return "";
    const date = new Date(iso);
    return new Date(date.getTime() - date.getTimezoneOffset() * 60000)
      .toISOString()
      .slice(0, -1);
  }
  // Idle/ready/failed -> submit -> loading; one request at a time.
  // Loading -> response -> ready, rejection -> failed. Unmount aborts it.
  async function search(form: HTMLFormElement) {
    if (pending.current) return;
    const values = new FormData(form);
    const end =
      range === "custom"
        ? new Date(bounds?.end ?? String(values.get("end")))
        : new Date();
    const start =
      range === "custom"
        ? new Date(bounds?.start ?? String(values.get("start")))
        : new Date(end.getTime() - Number(range) * 60000);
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
    for (const name of ["text", "runId", "requestId", "service", "environment"])
      if (values.get(name)) input[name] = String(values.get(name)).trim();
    if (level) input.level = level;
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
        <LinkButton
          icon={<OpenIcon />}
          href="/api/operator/logs/open"
          target="_blank"
          rel="noopener noreferrer"
        >
          Open Axiom
        </LinkButton>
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
          <div className="arc-search">
            <SearchIcon />
            <Input
              ref={text}
              name="text"
              aria-label="Search text"
              placeholder="Search logs"
              type="search"
              maxLength={200}
            />
          </div>
          <Select
            aria-label="Time range"
            value={range}
            items={{
              "15": "Last 15 minutes",
              "60": "Last hour",
              "360": "Last 6 hours",
              "1440": "Last 24 hours",
              custom: "Custom range",
            }}
            onValueChange={(next) => next && setRange(next)}
          />
          <Select
            aria-label="Level"
            value={level}
            items={{
              "": "All levels",
              debug: "Debug",
              info: "Info",
              warn: "Warning",
              error: "Error",
            }}
            onValueChange={(next) => setLevel(next ?? "")}
          />
          <Button
            icon={<FilterIcon />}
            aria-expanded={filters}
            aria-controls="admin-filters"
            onClick={() => setFilters(!filters)}
          >
            Filters
          </Button>
          <Button
            variant="primary"
            type="submit"
            disabled={!logs.searchConfigured || state.phase === "loading"}
          >
            {state.phase === "loading" ? "Searching…" : "Search logs"}
          </Button>
        </div>
        {range === "custom" && (
          <div
            className="admin-filters admin-time-range"
            onChange={() => setBounds(undefined)}
          >
            <label>
              Start time
              <Input
                name="start"
                defaultValue={localDate(bounds?.start)}
                step="any"
                type="datetime-local"
                required
              />
            </label>
            <label>
              End time
              <Input
                name="end"
                defaultValue={localDate(bounds?.end)}
                step="any"
                type="datetime-local"
                required
              />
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
            <p
              role="status"
              className={
                state.result.events.length &&
                !state.result.partial &&
                !state.result.limitReached
                  ? "admin-sr"
                  : undefined
              }
            >
              {state.result.partial
                ? "Results are incomplete. Narrow the search or open Axiom."
                : state.result.limitReached
                  ? "Result limit reached. Narrow the search or open Axiom."
                  : state.result.events.length === 0
                    ? "No logs found."
                    : `${state.result.events.length} ${state.result.events.length === 1 ? "event" : "events"}`}
            </p>
            {state.result.events.length > 0 && (
              <div className="admin-list">
                <div className="log-row admin-labels">
                  <span>Time (UTC)</span>
                  <span>Level</span>
                  <span>Message</span>
                  <span>Service</span>
                </div>
                {state.result.events.map((raw, index) => {
                  const event = eventMessage(raw);
                  const message =
                    typeof event.message === "string"
                      ? event.message
                      : "Log event";
                  const severity =
                    typeof event.level === "string"
                      ? event.level.toLowerCase()
                      : "";
                  const time = Date.parse(String(raw._time));
                  return (
                    <Disclosure
                      defaultOpen={index === 0}
                      key={`${index}-${String(raw._time || "")}`}
                      className="admin-event"
                      label={
                        <>
                          <time
                            title={
                              Number.isFinite(time)
                                ? new Date(time).toUTCString()
                                : undefined
                            }
                          >
                            {Number.isFinite(time)
                              ? new Date(time).toISOString().slice(11, 19)
                              : "–"}
                          </time>
                          <span className="log-level" data-level={severity}>
                            {severity === "warn"
                              ? "Warning"
                              : severity.charAt(0).toUpperCase() +
                                  severity.slice(1) || "–"}
                          </span>
                          <b>{message}</b>
                          <span>
                            {typeof event.service === "string"
                              ? event.service
                              : "–"}
                          </span>
                        </>
                      }
                    >
                      <pre>{JSON.stringify(event, null, 2)}</pre>
                    </Disclosure>
                  );
                })}
              </div>
            )}
          </>
        )}
      </section>
    </main>
  );
}
