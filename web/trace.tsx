"use client";
import { useEffect, useMemo, useState } from "react";
import { Button, LinkButton } from "@cloudflare/kumo/components/button";
import { Input } from "@cloudflare/kumo/components/input";
import { Pagination } from "@cloudflare/kumo/components/pagination";
import { Loader } from "@cloudflare/kumo/components/loader";
import { Link } from "@cloudflare/kumo/components/link";
import { Collapsible } from "@cloudflare/kumo/components/collapsible";
import {
  IconInboxArrowDownOutline18 as DownloadIcon,
  IconCircleInfoOutline18 as InfoIcon,
} from "nucleo-ui-essential-outline-18";
import { describeTrace, traceContent } from "./trace-model.ts";
import { date } from "./model.ts";
import type { Detail, RequestFn } from "./model.ts";
import type { Evidence } from "../src/domain.ts";

const duration = (start: number, end: number) =>
  end - start < 1000
    ? `${Math.max(0, end - start)} ms`
    : `${((end - start) / 1000).toFixed(1)} s`;
const key = (item: Evidence) => item.trace?.spanId || item.id;
const compactTarget = (value: string) => value.replace(/^https?:\/\//i, "");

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
  const children = useMemo(() => {
    const grouped = new Map<string, Evidence[]>();
    for (const row of rows) {
      if (!row.trace?.parentId) continue;
      const siblings = grouped.get(row.trace.parentId) || [];
      siblings.push(row);
      grouped.set(row.trace.parentId, siblings);
    }
    return grouped;
  }, [rows]);
  const filtered = rows.filter((item) => {
    if (
      failedOnly &&
      item.trace?.status !== "failed" &&
      !(item.observation.status && item.observation.status >= 400) &&
      !item.observation.blocked?.length
    )
      return false;
    const description = describeTrace(item, children.get(key(item)) || []);
    return (
      !search.trim() ||
      `${description.action} ${description.target} ${description.result} ${item.trace?.name || ""} ${item.trace?.preview || ""} ${item.observation.url || ""} ${item.trace?.status || ""} ${item.phase}`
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
          const description = describeTrace(
            loaded?.id === row.id ? loaded : row,
            children.get(id) || [],
          );
          const text = description.action;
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
                    {compactTarget(description.target) || description.preview}
                  </small>
                </span>
                {description.result ? (
                  <span
                    className={`trace-result${description.failed ? " trace-failed" : ""}`}
                  >
                    {description.result}
                  </span>
                ) : null}
                {description.durationMs !== undefined ? (
                  <span className="trace-duration">
                    {duration(0, description.durationMs)}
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
  const related = item ? children.get(key(item)) || [] : [];
  const usage = detail.cost?.modelUsage.find(
    (entry) =>
      trace?.type === "turn" &&
      entry.sessionId === trace.sessionId &&
      entry.turnId === trace.turnId,
  );
  const body = traceContent(loaded?.observation.body);
  const description = loaded ? describeTrace(loaded, related) : undefined;
  const output = description?.output;
  const fields =
    output && typeof output === "object" && !Array.isArray(output)
      ? Object.entries(output)
          .filter(
            ([, value]) =>
              value === null ||
              ["string", "number", "boolean"].includes(typeof value),
          )
          .filter(([name]) => !/(?:^id$|Id$|_id$)/.test(name))
      : [];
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
        <LinkButton
          href={`/api/runs/${detail.run.id}/trace`}
          download={`lux-trace-${detail.run.id}.json`}
          variant="ghost"
          size="sm"
          shape="square"
          className="trace-icon-action"
          aria-label="Export trace"
          title="Export trace"
          icon={<DownloadIcon size={16} strokeWidth={1} aria-hidden="true" />}
        >
          <span className="trace-touch-label">Export trace</span>
        </LinkButton>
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
      <div className="trace-workspace">
        <div className="trace-steps">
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
          ) : !loaded || loaded.id !== item.id ? (
            <p>
              <Loader /> Loading trace details…
            </p>
          ) : (
            <Collapsible.Root key={loaded.id}>
              <header className="trace-inspector-heading">
                <h3>{description!.action}</h3>
                <Collapsible.Trigger
                  render={
                    <Button
                      variant="ghost"
                      size="sm"
                      shape="square"
                      className="trace-icon-action"
                      aria-label="Details"
                      title="Details"
                      icon={
                        <InfoIcon
                          size={16}
                          strokeWidth={1}
                          aria-hidden="true"
                        />
                      }
                    />
                  }
                >
                  <span className="trace-touch-label">Details</span>
                </Collapsible.Trigger>
              </header>
              {description!.target ? (
                <p className="trace-target">
                  {/^https?:\/\//i.test(description!.target) ? (
                    <Link
                      href={description!.target}
                      title={description!.target}
                      target="_blank"
                      rel="noopener"
                    >
                      {compactTarget(description!.target)}
                    </Link>
                  ) : (
                    description!.target
                  )}
                </p>
              ) : null}
              {description!.result || description!.durationMs !== undefined ? (
                <p
                  className={`trace-outcome${description!.failed ? " trace-failed" : ""}`}
                >
                  <span>{description!.result}</span>
                  {description!.durationMs !== undefined ? (
                    <> · {duration(0, description!.durationMs)}</>
                  ) : null}
                </p>
              ) : null}
              {["string", "number", "boolean"].includes(typeof output) &&
              output !== "" ? (
                <div className="trace-prose">{String(output)}</div>
              ) : fields.length ? (
                <dl className="trace-output-fields">
                  {fields.map(([name, value]) => (
                    <div key={name}>
                      <dt>
                        {name.charAt(0).toUpperCase() +
                          name.slice(1).replaceAll("_", " ")}
                      </dt>
                      <dd>{value === null ? "None" : String(value)}</dd>
                    </div>
                  ))}
                </dl>
              ) : null}
              {loaded.observation.bodyTruncated ? (
                <p>The saved text reached the 30,000-character limit.</p>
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
              <Collapsible.Panel className="trace-raw-details">
                {related.length ? (
                  <>
                    <h4>Linked evidence and provider records</h4>
                    {related.map((row) => (
                      <Button
                        key={row.id}
                        variant="secondary"
                        onClick={() => setSelected(key(row))}
                      >
                        {describeTrace(row).action} ·{" "}
                        {describeTrace(row).result}
                      </Button>
                    ))}
                  </>
                ) : null}
                <p>
                  {loaded.phase} · {date(loaded.createdAt)}
                </p>
                {description!.durationMs !== undefined ? (
                  <p>
                    {trace?.timing === "measured"
                      ? "Measured by Lux"
                      : "Reported by the provider"}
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
                <h4>
                  {loaded.kind === "trace"
                    ? "Saved content"
                    : "Inputs and result"}
                </h4>
                <pre>
                  {JSON.stringify(
                    loaded.kind === "trace"
                      ? body
                      : {
                          inputs: loaded.action,
                          result: (({
                            screenshot: _screenshot,
                            ...observation
                          }) => observation)(loaded.observation),
                        },
                    null,
                    2,
                  )}
                </pre>
                <h4>Identifiers</h4>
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
              </Collapsible.Panel>
            </Collapsible.Root>
          )}
        </section>
      </div>
    </section>
  );
}
