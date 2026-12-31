import { Readout } from "./uiarc/animated-counter/animated-counter";
import { useEffect, useId, useMemo, useRef, useState } from "react";
import { sharedLogPath } from "../src/page-address.ts";
import { onPageReturn } from "./attention.ts";
import { Select } from "./arc/select.tsx";
import { Popover } from "./arc/popover.tsx";
import { RequestBody } from "./run-requests.tsx";
import { Button } from "./arc/button.tsx";
import { Checkbox } from "@cloudflare/kumo/components/checkbox";
import { SearchField } from "./arc/field.tsx";
import { Pending, Placeholder } from "./loading.tsx";
import type {
  RunLog,
  RunLogCounts,
  RunLogPage,
  RunLogStatus,
  RunLogType,
} from "../src/run-logs.ts";
import { runLogStatus } from "../src/run-log-status.ts";
import { EvidenceRecord } from "./evidence-detail.tsx";
import {
  RunLogTimeline,
  RequestTicks,
  isRequest,
  clock,
  count,
  records,
} from "./run-log-timeline.tsx";
import {
  NextIcon,
  DownIcon,
  AppIcon,
  FilesIcon,
  FilterIcon,
  GlobeIcon,
  LinkIcon,
  ListIcon,
  SparkleIcon,
  WipeIcon,
} from "./icons.tsx";
import type { RequestFn } from "./model.ts";

export const RUN_LOG_KINDS: Record<
  RunLogType,
  { label: string; icon: typeof AppIcon }
> = {
  page: { label: "Page action", icon: AppIcon },
  network: { label: "Network", icon: WipeIcon },
  http: { label: "HTTP check", icon: GlobeIcon },
  agent: { label: "Agent step", icon: SparkleIcon },
  report: { label: "Report", icon: FilesIcon },
  file: { label: "File", icon: FilesIcon },
  other: { label: "Other", icon: ListIcon },
};
const STATUSES: RunLogStatus[] = ["2xx", "3xx", "4xx", "5xx"];
const PAGE = 50;

type Filters = {
  search: string;
  linked: boolean;
  type: string[];
  status: string[];
  method: string[];
  host: string[];
};
const NO_FILTERS: Filters = {
  search: "",
  linked: false,
  type: [],
  status: [],
  method: [],
  host: [],
};

/** The address a record's own link opens: the logs page with that record open. */
export const runLogHref = (
  runId: string,
  findingId?: string,
  record?: string,
) => {
  const query = new URLSearchParams();
  if (findingId) query.set("finding", findingId);
  if (record) query.set("record", record);
  const text = query.toString();
  return `#logs/${runId}${text ? `?${text}` : ""}`;
};

/**
 * Every record saved from a run, with search and every filter beside the list.
 * Opened from a finding, it starts on the records the finding cites.
 */
export function RunLogs({
  embedded = false,
  runId,
  findingId,
  request,
  record,
  revision,
  notify,
}: {
  embedded?: boolean;
  runId: string;
  /** Marks this finding's records, and starts on them. */
  findingId?: string;
  request: RequestFn;
  /** A record to open first. */
  record?: string;
  /** Changes as the run saves more, so an empty list is read again. */
  revision?: string;
  notify?: (message: string) => void;
}) {
  const [filters, setFilters] = useState<Filters>({
    ...NO_FILTERS,
    linked: !!findingId && !record,
  });
  const [typed, setTyped] = useState("");
  const [state, setState] = useState<
    | { state: "loading" }
    | { state: "failed"; message: string }
    | { state: "ready" }
  >({ state: "loading" });
  const [data, setData] = useState<RunLogPage>();
  const [more, setMore] = useState<"idle" | "loading" | "failed">("idle");
  const [open, setOpen] = useState(record);
  const [attempt, setAttempt] = useState(0);
  const [filtersOpen, setFiltersOpen] = useState(false);
  // A finding whose records were not saved starts on the whole run instead
  // of an empty list. This happens once; the person's own choice then stands.
  const widened = useRef(false);
  const id = useId();
  const rows = useRef<HTMLOListElement>(null);
  const pageRequest = useRef(0);

  useEffect(() => {
    const timer = setTimeout(
      () =>
        setFilters((current) =>
          current.search === typed.trim()
            ? current
            : { ...current, search: typed.trim() },
        ),
      250,
    );
    return () => clearTimeout(timer);
  }, [typed]);

  const query = useMemo(() => {
    const params = new URLSearchParams();
    if (filters.search) params.set("search", filters.search);
    if (filters.linked)
      if (findingId) params.set("findingId", findingId);
      else params.set("linked", "true");
    for (const key of ["type", "status", "method", "host"] as const)
      if (filters[key].length) params.set(key, filters[key].join(","));
    params.set("limit", String(PAGE));
    return params.toString();
  }, [filters, findingId]);

  useEffect(() => {
    let current = true;
    setState({ state: "loading" });
    pageRequest.current++;
    setMore("idle");
    request<RunLogPage>(`/api/runs/${runId}/logs?${query}`)
      .then((result) => {
        if (!current) return;
        if (
          !widened.current &&
          filters.linked &&
          !result.matched &&
          result.total
        ) {
          widened.current = true;
          setFilters((value) => ({ ...value, linked: false }));
          return;
        }
        widened.current = true;
        setData(result);
        setState({ state: "ready" });
      })
      .catch((cause) => {
        if (current)
          setState({
            state: "failed",
            message:
              cause instanceof Error
                ? cause.message
                : "The records could not be loaded.",
          });
      });
    return () => {
      current = false;
    };
    // filters.linked is part of query.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [runId, query, request, attempt]);

  const empty = useRef(false);
  empty.current = state.state === "ready" && !data?.total;
  useEffect(() => {
    if (empty.current) setAttempt((value) => value + 1);
  }, [revision]);

  // The run tab already follows the run's retention revision. A direct link
  // has no parent run, so check availability without resetting filters or
  // replacing pages the reader has loaded while evidence is still available.
  const watchRecords = !embedded && state.state === "ready" && !!data?.total;
  useEffect(() => {
    if (!watchRecords) return;
    let current = true;
    let checking = false;
    const check = async () => {
      if (checking || document.visibilityState !== "visible") return;
      checking = true;
      try {
        const page = await request<RunLogPage>(
          `/api/runs/${runId}/logs?limit=1`,
        );
        if (!current || page.total) return;
        pageRequest.current++;
        setData(page);
        setOpen(undefined);
      } catch {
        if (current) {
          pageRequest.current++;
          setData(undefined);
          setState({
            state: "failed",
            message: "The records could not be loaded.",
          });
        }
      } finally {
        checking = false;
      }
    };
    const stop = onPageReturn(() => void check());
    const interval = window.setInterval(() => void check(), 300000);
    return () => {
      current = false;
      stop();
      window.clearInterval(interval);
    };
  }, [watchRecords, request, runId]);

  const loadMore = () => {
    if (!data?.nextCursor || more === "loading") return;
    const token = ++pageRequest.current;
    setMore("loading");
    request<RunLogPage>(
      `/api/runs/${runId}/logs?${query}&cursor=${data.nextCursor}`,
    )
      .then((next) => {
        if (token !== pageRequest.current) return;
        setData((current) =>
          current
            ? { ...next, logs: [...current.logs, ...next.logs] }
            : current,
        );
        setMore("idle");
      })
      .catch(() => {
        if (token === pageRequest.current) setMore("failed");
      });
  };

  const toggle = (key: "type" | "status" | "method" | "host", value: string) =>
    setFilters((current) => ({
      ...current,
      [key]: current[key].includes(value)
        ? current[key].filter((item) => item !== value)
        : [...current[key], value],
    }));
  const filtered =
    !!filters.search ||
    filters.linked ||
    filters.type.length +
      filters.status.length +
      filters.method.length +
      filters.host.length >
      0;
  const clear = () => {
    setTyped("");
    setFilters(NO_FILTERS);
  };
  const counts = data?.counts;
  const linkedLabel = findingId
    ? "Linked to this finding"
    : "Linked to a finding";

  const search = (
    <SearchField
      className="run-logs-search"
      label="Search records"
      maxLength={200}
      placeholder={
        embedded ? "Search records" : "Search by address, action or text"
      }
      value={typed}
      onValueChange={setTyped}
    />
  );
  const summary = data ? (
    <span className="run-logs-count" role="status">
      {/* Read from the loaded answer, so the count always matches the list. */}
      {data.matched !== data.total && (
        <>
          <Readout value={data.matched} text={count(data.matched)} /> of{" "}
        </>
      )}
      <Readout value={data.total} text={records(data.total)} />
    </span>
  ) : null;

  const list =
    state.state === "failed" ? (
      <div className="run-logs-message" role="alert">
        <p>{state.message}</p>
        <Button
          variant="secondary"
          onClick={() => setAttempt((value) => value + 1)}
        >
          Retry
        </Button>
      </div>
    ) : !data ? (
      <Pending label="Loading records" className="run-logs-list">
        {["46%", "58%", "38%"].map((width) => (
          <div className="run-log run-log-row" key={width}>
            <Placeholder width={64} />
            <Placeholder width={72} />
            <Placeholder width={width} />
          </div>
        ))}
      </Pending>
    ) : !data.total ? (
      <div className="run-logs-message">
        <p>No records are available for this run.</p>
      </div>
    ) : !data.logs.length ? (
      <div className="run-logs-message">
        <p>No records match.</p>
        <Button variant="secondary" onClick={clear}>
          Clear filters
        </Button>
      </div>
    ) : (
      <>
        {record &&
        open === record &&
        !data.logs.some((log) => log.id === record) ? (
          // The linked record is further down than this page of the list.
          <div className="run-logs-linked-record">
            <div className="run-log-detail trace-detail">
              <EvidenceRecord id={record} request={request} />
              <Button variant="secondary" onClick={() => setOpen(undefined)}>
                Close record
              </Button>
            </div>
          </div>
        ) : null}
        <ol
          ref={rows}
          className="run-logs-list"
          aria-label="Records"
          aria-busy={state.state === "loading"}
        >
          {data.logs.map((log) => (
            <LogRow
              key={log.id}
              embedded={embedded}
              log={log}
              marked={
                findingId
                  ? log.findingIds.includes(findingId)
                  : log.findingIds.length > 0
              }
              open={open === log.id}
              toggle={() =>
                setOpen((current) => (current === log.id ? undefined : log.id))
              }
              request={request}
              link={
                notify
                  ? () =>
                      void navigator.clipboard
                        .writeText(
                          location.origin +
                            sharedLogPath(
                              new URL(location.href),
                              runLogHref(runId, findingId, log.id),
                              log.id,
                            ),
                        )
                        .then(
                          () => notify("Link copied."),
                          () => notify("Could not copy the link."),
                        )
                  : undefined
              }
            />
          ))}
        </ol>
        {data.nextCursor ? (
          <div className="run-logs-more">
            <Button
              variant="secondary"
              disabled={state.state === "loading"}
              loading={more === "loading"}
              onClick={loadMore}
            >
              Show more
            </Button>
            <span className="sub" role="status">
              {more === "failed" ? (
                "Could not load more. Try again."
              ) : (
                <>
                  Showing{" "}
                  <Readout
                    value={data.logs.length}
                    text={count(data.logs.length)}
                  />{" "}
                  of <Readout value={data.matched} text={count(data.matched)} />
                </>
              )}
            </span>
          </div>
        ) : null}
      </>
    );

  const timeline = data?.timeline ? (
    <RunLogTimeline timeline={data.timeline} />
  ) : null;

  const extra = counts ? (
    <>
      <FilterGroup label="Finding">
        <Checkbox
          label={`${linkedLabel} (${count(counts.linked)})`}
          checked={filters.linked}
          onCheckedChange={(checked) =>
            setFilters((current) => ({ ...current, linked: !!checked }))
          }
        />
      </FilterGroup>
      <CountGroup
        label="Type"
        counts={counts.type}
        names={Object.fromEntries(
          Object.entries(RUN_LOG_KINDS).map(([key, value]) => [
            key,
            value.label,
          ]),
        )}
        order={Object.keys(RUN_LOG_KINDS)}
        selected={filters.type}
        toggle={(value) => toggle("type", value)}
      />
    </>
  ) : null;
  const groups = counts ? (
    <div className="run-logs-filters" id={`${id}-filters`}>
      {extra}
      <CountGroup
        label="Status"
        counts={counts.status}
        order={STATUSES}
        selected={filters.status}
        toggle={(value) => toggle("status", value)}
      />
      <CountGroup
        label="Method"
        counts={counts.method}
        selected={filters.method}
        toggle={(value) => toggle("method", value)}
      />
      <CountGroup
        label="Site"
        counts={counts.host}
        selected={filters.host}
        toggle={(value) => toggle("host", value)}
      />
    </div>
  ) : null;

  if (embedded) {
    if (!data?.total || state.state === "failed")
      return <div className="run-logs">{list}</div>;
    const errors = filters.status.length === 2;
    const select = (key: "method" | "status" | "host", label: string) => {
      const items = Object.keys(data.counts[key]).sort();
      if (!items.length) return null;
      return (
        <Select
          aria-label={label}
          value={errors && key === "status" ? "" : filters[key][0] || ""}
          items={Object.fromEntries([
            ["", label],
            ...items.map((value) => [value, value]),
          ])}
          onValueChange={(value) =>
            setFilters((current) => ({
              ...current,
              [key]: value ? [value] : [],
            }))
          }
        />
      );
    };
    return (
      <div className="run-logs run-logs-tab">
        <div className="run-logs-toolbar">
          {summary}
          <Button
            variant={errors ? "secondary" : "ghost"}
            aria-pressed={errors}
            onClick={() =>
              setFilters((current) => ({
                ...current,
                status: errors ? [] : ["4xx", "5xx"],
              }))
            }
          >
            Errors only
          </Button>
        </div>
        <RequestTicks
          data={data}
          open={open}
          select={(recordId) => {
            setOpen(recordId);
            const row = rows.current?.querySelector<HTMLButtonElement>(
              `[data-record="${CSS.escape(recordId)}"]`,
            );
            row?.focus({ preventScroll: true });
            row?.scrollIntoView({ block: "nearest" });
          }}
        />
        <div className="run-logs-toolbar">
          {search}
          {select("method", "Method")}
          {select("status", "Status")}
          {select("host", "Domain")}
          <Popover>
            <Popover.Trigger
              render={
                <Button
                  shape="square"
                  icon={<FilterIcon size={16} />}
                  aria-label="Filter by type or finding"
                />
              }
            />
            <Popover.Content label="Filter by type or finding">
              <div className="run-logs-filters">{extra}</div>
            </Popover.Content>
          </Popover>
          {filtered && data.logs.length ? (
            <Button variant="ghost" onClick={clear}>
              Clear filters
            </Button>
          ) : null}
        </div>
        {data.logs.length ? (
          <div className="run-log-row request-head" aria-hidden="true">
            <span>Time</span>
            <span>Method</span>
            <span>Request or action</span>
            <span>Status</span>
          </div>
        ) : null}
        {list}
      </div>
    );
  }

  return (
    <div className="run-logs run-logs-page">
      <div className="run-logs-toolbar">
        {search}
        <Button
          className="run-logs-filter-toggle"
          variant="secondary"
          icon={<FilterIcon size={14} />}
          aria-expanded={filtersOpen}
          aria-controls={`${id}-filters`}
          onClick={() => setFiltersOpen((value) => !value)}
        >
          Filters
        </Button>
        {filtered ? (
          <Button variant="ghost" onClick={clear}>
            Clear filters
          </Button>
        ) : null}
        {summary}
      </div>
      {timeline}
      <div
        className="run-logs-columns"
        data-filters={filtersOpen ? "open" : undefined}
      >
        {groups}
        <div className="run-logs-results">{list}</div>
      </div>
    </div>
  );
}

function FilterGroup({
  label,
  children,
}: {
  label: string;
  children: React.ReactNode;
}) {
  return (
    <fieldset className="run-logs-group">
      <legend>{label}</legend>
      {children}
    </fieldset>
  );
}

function CountGroup({
  label,
  counts,
  names = {},
  order,
  selected,
  toggle,
}: {
  label: string;
  counts: RunLogCounts["method"] | RunLogCounts["type"];
  names?: Record<string, string>;
  /** A fixed order. Without one, the most frequent come first. */
  order?: readonly string[];
  selected: string[];
  toggle: (value: string) => void;
}) {
  const entries = Object.entries(counts as Record<string, number>);
  if (!entries.length) return null;
  entries.sort(
    order
      ? (a, b) => order.indexOf(a[0]) - order.indexOf(b[0])
      : (a, b) => b[1] - a[1] || a[0].localeCompare(b[0]),
  );
  return (
    <FilterGroup label={label}>
      {entries.slice(0, 12).map(([value, total]) => (
        <Checkbox
          key={value}
          label={`${names[value] || value} (${count(total)})`}
          checked={selected.includes(value)}
          onCheckedChange={() => toggle(value)}
        />
      ))}
    </FilterGroup>
  );
}

function LogRow({
  embedded,
  log,
  marked,
  open,
  toggle,
  request,
  link,
}: {
  embedded: boolean;
  log: RunLog;
  marked: boolean;
  open: boolean;
  toggle: () => void;
  request: RequestFn;
  link?: () => void;
}) {
  const id = useId();
  const type = RUN_LOG_KINDS[log.type];
  const Icon = type.icon;
  const status = runLogStatus(log.status);
  return (
    <li className="run-log" data-linked={marked || undefined}>
      {/* design-system: native button: one full-width row of columns that opens its record in place */}
      <button
        type="button"
        className="run-log-row"
        data-record={log.id}
        aria-expanded={open}
        aria-controls={`${id}-detail`}
        onClick={toggle}
      >
        <span className="run-log-time">{clock(log.at)}</span>
        {embedded ? (
          <span className="request-method">
            {isRequest(log) ? log.verb : type.label}
          </span>
        ) : (
          <span className="run-log-type">
            <Icon size={14} />
            {type.label}
          </span>
        )}
        <span className="run-log-what">
          {!embedded || !isRequest(log) ? (
            <span className="run-log-verb">{log.verb}</span>
          ) : null}
          {log.host ? (
            <code className="run-log-address">
              <span>{log.host}</span>
              {log.path}
            </code>
          ) : null}
          {log.target ? (
            <span className="run-log-target">{log.target}</span>
          ) : null}
        </span>
        <span className="run-log-marks">
          {marked ? (
            <span className="run-log-linked">
              <LinkIcon size={12} />
              Linked
            </span>
          ) : null}
          {log.status !== undefined ? (
            <span className="run-log-status" data-status={status}>
              {log.status}
            </span>
          ) : null}
        </span>
        {embedded ? (
          open ? (
            <DownIcon size={14} />
          ) : (
            <NextIcon size={14} />
          )
        ) : null}
      </button>
      {open ? (
        <div
          className={
            embedded ? "run-log-detail" : "run-log-detail trace-detail"
          }
          id={`${id}-detail`}
        >
          <EvidenceRecord id={log.id} request={request}>
            {embedded && isRequest(log)
              ? (loaded) => <RequestBody loaded={loaded} log={log} />
              : undefined}
          </EvidenceRecord>
          {link ? (
            <Button
              variant="secondary"
              icon={<LinkIcon size={14} />}
              onClick={link}
            >
              Copy link
            </Button>
          ) : null}
        </div>
      ) : null}
    </li>
  );
}
