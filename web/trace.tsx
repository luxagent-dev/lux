"use client";
import { useEffect, useMemo, useState } from "react";
import { Button } from "@cloudflare/kumo/components/button";
import { Input } from "@cloudflare/kumo/components/input";
import { Pagination } from "@cloudflare/kumo/components/pagination";
import { Loader } from "@cloudflare/kumo/components/loader";
import { Link } from "@cloudflare/kumo/components/link";
import { StatusBadge } from "./ui.tsx";
import { describeEvidence, date } from "./model.ts";
import type { Detail, RequestFn } from "./model.ts";
import type { Evidence } from "../src/domain.ts";

const duration = (start: number, end: number) =>
  end - start < 1000
    ? `${Math.max(0, end - start)} ms`
    : `${((end - start) / 1000).toFixed(1)} s`;
const key = (item: Evidence) => item.trace?.spanId || item.id;

export function TraceView({
  detail,
  request,
}: {
  detail: Detail;
  request: RequestFn;
}) {
  const [search, setSearch] = useState("");
  const [failedOnly, setFailedOnly] = useState(false);
  const [page, setPage] = useState(1);
  const [selected, setSelected] = useState("");
  const [loaded, setLoaded] = useState<Evidence>();
  const [error, setError] = useState("");
  const rows = useMemo(() => {
    const latest = new Map<string, Evidence>();
    detail.evidence
      .filter((item) => !item.trace?.fragmentOf)
      .forEach((item) => latest.set(key(item), item));
    const values = [...latest.values()].map((item) => ({
      ...item,
      ...(item.trace ? { trace: { ...item.trace } } : {}),
    }));
    const tools = new Map(
      values
        .filter((item) => item.trace?.timing === "measured")
        .map((item) => [
          `${item.trace?.sessionId}:${item.trace?.callId}`,
          item,
        ]),
    );
    // The provider's item order is the conversation order. Attach its tool
    // request/result to the measured Lux call, along with network evidence.
    const order = new Map(values.map((item, index) => [key(item), index]));
    const placed = new Set<string>();
    for (const item of values) {
      const tool =
        item.trace?.itemId && item.trace.callId
          ? tools.get(`${item.trace.sessionId}:${item.trace.callId}`)
          : undefined;
      if (tool) {
        if (!placed.has(key(tool))) {
          order.set(key(tool), order.get(key(item))! - 0.5);
          placed.add(key(tool));
        }
        item.trace = { ...item.trace!, parentId: key(tool) };
      }
    }
    return values.sort((a, b) => {
      if (a.trace?.type === "turn" && b.trace?.type === "turn")
        return (a.trace.startedAt || 0) - (b.trace.startedAt || 0);
      return order.get(key(a))! - order.get(key(b))!;
    });
  }, [detail.evidence]);
  const filtered = rows.filter((item) => {
    if (
      failedOnly &&
      item.trace?.status !== "failed" &&
      !(item.observation.status && item.observation.status >= 400) &&
      !item.observation.blocked?.length
    )
      return false;
    return (
      !search.trim() ||
      `${item.trace?.name || describeEvidence(item).action} ${item.trace?.preview || ""} ${item.observation.url || ""} ${item.trace?.status || ""} ${item.phase}`
        .toLowerCase()
        .includes(search.trim().toLowerCase())
    );
  });
  const currentPage = Math.min(
    page,
    Math.max(1, Math.ceil(filtered.length / 100)),
  );
  const visible = filtered.slice((currentPage - 1) * 100, currentPage * 100);
  const item =
    rows.find((row) => key(row) === selected) ||
    visible.find((row) => row.trace?.type === "message") ||
    visible[0];
  useEffect(() => {
    setLoaded(undefined);
    setError("");
    if (!item) return;
    let cancelled = false;
    request<Evidence>(`/api/evidence/${item.id}`)
      .then((value) => {
        if (!cancelled) setLoaded(value);
      })
      .catch((cause) => {
        if (!cancelled)
          setError(
            cause instanceof Error
              ? cause.message
              : "Trace details could not be loaded.",
          );
      });
    return () => {
      cancelled = true;
    };
  }, [item?.id, request]);
  const measured = rows.filter((row) => row.trace?.startedAt !== undefined);
  const start = Math.min(
    Date.parse(detail.run.createdAt),
    ...measured.map((row) => row.trace!.startedAt!),
  );
  const end = Math.max(
    start + 1,
    ...measured.map((row) => row.trace!.endedAt || row.trace!.startedAt!),
  );
  const live = [
    "queued",
    "running",
    "verifying",
    "stopping",
    "cleaning",
  ].includes(detail.run.state);
  const activeTool = rows.find(
    (row) =>
      row.trace?.timing === "measured" && row.trace.status === "in_progress",
  );
  const label = activeTool
    ? `Tool in progress: ${activeTool.trace!.name}`
    : detail.run.state === "verifying"
      ? "Verification in progress"
      : ["stopping", "cleaning"].includes(detail.run.state)
        ? "Cleanup in progress"
        : live
          ? "Waiting for the model or worker"
          : "Run finished";
  const byParent = new Map<string, Evidence[]>();
  for (const row of visible) {
    const parent =
      !search &&
      !failedOnly &&
      row.trace?.parentId &&
      visible.some((candidate) => key(candidate) === row.trace?.parentId)
        ? row.trace.parentId
        : "";
    byParent.set(parent, [...(byParent.get(parent) || []), row]);
  }
  function tree(parent: string, ancestors = new Set<string>()) {
    return (
      <ol className="trace-tree">
        {(byParent.get(parent) || []).map((row) => {
          const id = key(row),
            step = row.trace,
            hasChildren = byParent.has(id) && !ancestors.has(id);
          const text = step?.name || describeEvidence(row).action;
          return (
            <li key={id}>
              <button
                type="button"
                className="trace-step-button"
                aria-pressed={key(item || row) === id}
                onClick={() => setSelected(id)}
              >
                <span className="trace-step-label">
                  {text}
                  <small>
                    {step?.preview || row.observation.url || row.phase}
                  </small>
                </span>
                {step ? <StatusBadge value={step.status} /> : null}
                {step?.startedAt !== undefined && step.endedAt !== undefined ? (
                  <span className="trace-duration">
                    {duration(step.startedAt, step.endedAt)}
                  </span>
                ) : null}
              </button>
              {step?.startedAt !== undefined && step.endedAt !== undefined ? (
                <div
                  className="trace-time-track"
                  aria-label={`${text} duration ${duration(step.startedAt, step.endedAt)}`}
                >
                  <span
                    style={{
                      marginLeft: `${(100 * Math.max(0, step.startedAt - start)) / (end - start)}%`,
                      width: `${(100 * Math.max(1, step.endedAt - step.startedAt)) / (end - start)}%`,
                    }}
                  />
                </div>
              ) : null}
              {hasChildren ? (
                <details
                  open={step?.type === "session" || step?.type === "turn"}
                >
                  <summary>{byParent.get(id)!.length} linked steps</summary>
                  {tree(id, new Set([...ancestors, id]))}
                </details>
              ) : null}
            </li>
          );
        })}
      </ol>
    );
  }
  const trace = loaded?.trace;
  const related = item
    ? rows.filter((row) => row.trace?.parentId === key(item))
    : [];
  const usage = detail.cost?.modelUsage.find(
    (entry) =>
      trace?.type === "turn" &&
      entry.sessionId === trace.sessionId &&
      entry.turnId === trace.turnId,
  );
  let body: unknown;
  try {
    body = loaded?.observation.body
      ? JSON.parse(loaded.observation.body)
      : undefined;
  } catch {
    body = loaded?.observation.body;
  }
  const content =
    body && typeof body === "object"
      ? (body as Record<string, unknown>)
      : undefined;
  const textParts =
    trace?.type === "message"
      ? content?.content
      : trace?.type === "reasoning"
        ? content?.summary
        : undefined;
  const prose = Array.isArray(textParts)
    ? textParts
        .flatMap((part) =>
          part &&
          typeof part === "object" &&
          "text" in part &&
          typeof part.text === "string"
            ? [part.text]
            : [],
        )
        .join("\n")
    : "";
  const findings = item
    ? detail.findings.filter(
        (finding) =>
          finding.evidenceIds.includes(item.id) ||
          related.some((row) => finding.evidenceIds.includes(row.id)),
      )
    : [];
  return (
    <section className="run-trace" aria-label="Agent trace">
      {detail.run.traceError ? (
        <p className="form-error">{detail.run.traceError}</p>
      ) : null}
      <div className="trace-toolbar">
        <p role="status">{label}</p>
        <Link href={`/api/runs/${detail.run.id}/trace`}>
          Download OpenTelemetry trace
        </Link>
      </div>
      {!rows.some((row) => row.kind === "trace") ? (
        <p>
          This run has no saved model conversation. Its recorded evidence is
          shown below.
        </p>
      ) : null}
      {detail.evidenceExpired ? (
        <p>Trace content has expired under the account retention setting.</p>
      ) : null}
      <div className="evidence-toolbar">
        <div
          className="evidence-filters"
          role="group"
          aria-label="Trace filter"
        >
          <button
            type="button"
            aria-pressed={!failedOnly}
            onClick={() => {
              setFailedOnly(false);
              setPage(1);
            }}
          >
            All steps
          </button>
          <button
            type="button"
            aria-pressed={failedOnly}
            onClick={() => {
              setFailedOnly(true);
              setPage(1);
            }}
          >
            Failed steps
          </button>
        </div>
        <Input
          type="search"
          aria-label="Search trace"
          placeholder="Search trace"
          value={search}
          onValueChange={(value) => {
            setSearch(value);
            setPage(1);
          }}
        />
      </div>
      <div className="trace-workspace">
        <div className="trace-steps">
          {filtered.length ? (
            tree("")
          ) : (
            <p>No trace steps match this filter.</p>
          )}
          {filtered.length > 100 ? (
            <Pagination
              page={currentPage}
              perPage={100}
              totalCount={filtered.length}
              setPage={setPage}
              controls="simple"
            />
          ) : null}
        </div>
        <section className="trace-inspector" aria-label="Trace details">
          {error ? (
            <>
              <p className="form-error">{error}</p>
              <Button
                onClick={() => {
                  setError("");
                  request<Evidence>(`/api/evidence/${item!.id}`)
                    .then(setLoaded)
                    .catch((cause) =>
                      setError(
                        cause instanceof Error
                          ? cause.message
                          : "Trace details could not be loaded.",
                      ),
                    );
                }}
              >
                Retry
              </Button>
            </>
          ) : !item ? (
            <p>No trace data yet.</p>
          ) : !loaded ? (
            <p>
              <Loader /> Loading trace details…
            </p>
          ) : (
            <>
              <div className="trace-inspector-head">
                <h3>{trace?.name || describeEvidence(loaded).action}</h3>
                {trace ? <StatusBadge value={trace.status} /> : null}
              </div>
              <p>
                {loaded.phase} · {date(loaded.createdAt)}
              </p>
              {trace?.startedAt !== undefined && trace.endedAt !== undefined ? (
                <p>
                  Duration: {duration(trace.startedAt, trace.endedAt)} ·{" "}
                  {trace.timing === "measured"
                    ? "Measured by Lux"
                    : "Reported by the provider"}
                </p>
              ) : trace?.timing === "observed" ? (
                <p>
                  The provider does not give a start or end time for this item.
                </p>
              ) : null}
              {usage ? (
                <p>
                  Input: {usage.tokens.input ?? "Unknown"} tokens · Output:{" "}
                  {usage.tokens.output ?? "Unknown"} tokens ·{" "}
                  {usage.estimatedMicros === null
                    ? "Cost unavailable"
                    : `Estimated cost: $${(usage.estimatedMicros / 1000000).toFixed(6)}`}
                </p>
              ) : null}
              {prose ? <div className="trace-prose">{prose}</div> : null}
              {loaded.observation.bodyTruncated ? (
                <p>The saved text reached the 30,000-character limit.</p>
              ) : null}
              {loaded.kind !== "trace" ? (
                <>
                  <h4>Inputs</h4>
                  <pre>{JSON.stringify(loaded.action, null, 2)}</pre>
                  <h4>Result</h4>
                  <pre>
                    {JSON.stringify(
                      (({ screenshot: _screenshot, ...observation }) =>
                        observation)(loaded.observation),
                      null,
                      2,
                    )}
                  </pre>
                </>
              ) : null}
              {loaded.kind === "trace" && !prose ? (
                <>
                  <h4>Saved content</h4>
                  <pre>
                    {typeof body === "string"
                      ? body
                      : JSON.stringify(body, null, 2)}
                  </pre>
                </>
              ) : null}
              {loaded.observation.screenshot ? (
                <Link
                  href={`/api/evidence/${loaded.id}/screenshot`}
                  target="_blank"
                  rel="noopener"
                >
                  View private screenshot
                </Link>
              ) : null}
              {related.length ? (
                <>
                  <h4>Linked evidence and provider records</h4>
                  {related.map((row) => (
                    <Button
                      key={row.id}
                      variant="secondary"
                      onClick={() => setSelected(key(row))}
                    >
                      {row.trace?.name || "Evidence"} · {row.kind}
                    </Button>
                  ))}
                </>
              ) : null}
              {findings.length ? (
                <>
                  <h4>Findings</h4>
                  {findings.map((finding) => (
                    <Link key={finding.id} href={`#finding/${finding.id}`}>
                      {finding.title}
                    </Link>
                  ))}
                </>
              ) : null}
              <details>
                <summary>Trace identifiers</summary>
                <pre>
                  {JSON.stringify(
                    {
                      evidenceId: loaded.id,
                      traceId: trace?.traceId,
                      spanId: trace?.spanId,
                      parentId: trace?.parentId,
                      sessionId: trace?.sessionId,
                      turnId: trace?.turnId,
                      callId: trace?.callId,
                    },
                    null,
                    2,
                  )}
                </pre>
              </details>
            </>
          )}
        </section>
      </div>
    </section>
  );
}
