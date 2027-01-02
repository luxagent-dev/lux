import { Input } from "@cloudflare/kumo/components/input";
import { Select } from "@cloudflare/kumo/components/select";
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";
import { Button } from "@cloudflare/kumo/components/button";
import type { RequestFn } from "./model.ts";
import { Select as ArcSelect } from "./arc/select.tsx";
import { RefreshIcon } from "./icons.tsx";
import { Waiting } from "./loading.tsx";
import { ControlTooltip } from "./ui.tsx";

export type Page<T> = {
  items: T[];
  nextCursor: string | null;
  previousCursor: string | null;
  // Agent pages grouped by status report each group's size across all pages.
  groupCounts?: Record<string, number>;
};
type Saved = {
  revision?: string;
  number: number;
  cursor?: string;
  result: Page<unknown>;
};
const historyCache = () => ({
  pages: new Map<string, Saved>(),
  pending: new Map<
    string,
    { request: RequestFn; value: Promise<Page<unknown>> }
  >(),
});
const HistoryContext = createContext(historyCache());
export function HistoryProvider({
  scope,
  children,
}: {
  scope: string;
  children: ReactNode;
}) {
  const cache = useMemo(historyCache, [scope]);
  return (
    <HistoryContext.Provider value={cache}>{children}</HistoryContext.Provider>
  );
}

// Matching reads share only the in-flight promise, within this workspace and
// revision. Settled or failed reads leave the map so explicit retries stay fresh.
export function useHistoryRequest(request: RequestFn, revision?: string) {
  const { pending } = useContext(HistoryContext);
  return useCallback(
    <T,>(query: Record<string, unknown>, retry = false): Promise<Page<T>> => {
      const key = JSON.stringify([
        revision,
        Object.fromEntries(
          Object.entries(query).sort(([a], [b]) => a.localeCompare(b)),
        ),
      ]);
      const existing = pending.get(key);
      if (!retry && existing?.request === request)
        return existing.value as Promise<Page<T>>;
      const value: Promise<Page<T>> = request<Page<T>>(
        "/api/history/search",
        "POST",
        query,
      ).finally(() => {
        if (pending.get(key)?.value === value) pending.delete(key);
      });
      pending.set(key, { request, value });
      return value;
    },
    [request, revision, pending],
  );
}

// The list a query asks for. Its first page is kept and requested under this.
const pageKey = (
  kind: string,
  query: Record<string, unknown>,
  search: string,
) =>
  JSON.stringify({
    kind,
    ...query,
    ...(typeof query.search === "string" ? { search } : {}),
  });
const PAGE_SIZE = 25;
const PAGES_KEPT = 20;

/**
 * Reads a list's first page before anyone opens the list, so it shows at once
 * when they do. A list that is already kept is not read again. The answer is
 * the page, or nothing when the list was kept.
 */
export function useEarlyHistory(request: RequestFn, revision?: string) {
  const { pages: cache } = useContext(HistoryContext);
  const requestPage = useHistoryRequest(request, revision);
  return useCallback(
    async <T,>(kind: string, query: Record<string, unknown>) => {
      const key = pageKey(
        kind,
        query,
        typeof query.search === "string" ? query.search : "",
      );
      if (cache.has(key)) return;
      const result = await requestPage<T>({
        kind,
        ...JSON.parse(key),
        pageSize: PAGE_SIZE,
        cursor: undefined,
      });
      // The list may have opened, and read a later page, in the meantime.
      if (!cache.has(key)) {
        cache.set(key, { number: 1, cursor: undefined, result, revision });
        if (cache.size > PAGES_KEPT) cache.delete(cache.keys().next().value!);
      }
      return result;
    },
    [cache, requestPage, revision],
  );
}

export function PagedHistory<T>({
  kind,
  request,
  query = {},
  children,
  empty,
  placeholder,
  revision,
  compactControls = false,
  resetOnRevision = false,
  refreshTarget,
}: {
  compactControls?: boolean;
  // A page toolbar slot that shows Refresh as an icon button instead of a
  // text button under the list.
  refreshTarget?: HTMLElement | null;
  resetOnRevision?: boolean;
  revision?: string;
  kind: "agent" | "run" | "project" | "finding";
  request: RequestFn;
  query?: Record<string, unknown>;
  children: (items: T[], page: Page<T>) => ReactNode;
  empty?: ReactNode;
  placeholder?: ReactNode;
}) {
  const { pages: cache } = useContext(HistoryContext);
  const requestPage = useHistoryRequest(request, revision);
  const search = typeof query.search === "string" ? query.search : "";
  const [settledSearch, setSettledSearch] = useState(search);
  useEffect(() => {
    const timer = window.setTimeout(() => setSettledSearch(search), 150);
    return () => window.clearTimeout(timer);
  }, [search]);
  const key = pageKey(kind, query, settledSearch);
  const [saved, setSaved] = useState<Saved | undefined>(() => cache.get(key));
  const [pendingRequest, setPendingRequest] = useState(0);
  const pending = pendingRequest !== 0;
  const [error, setError] = useState("");
  const attempt = useRef({
    number: 1,
    cursor: undefined as string | undefined,
  });
  const sequence = useRef(0);
  const load = async (number: number, cursor?: string, retry = false) => {
    const current = ++sequence.current;
    if (number === 1) cursor = undefined;
    attempt.current = { number, cursor };
    setPendingRequest(current);
    setError("");
    try {
      const result = await requestPage<T>(
        {
          kind,
          ...JSON.parse(key),
          pageSize: PAGE_SIZE,
          cursor,
        },
        retry,
      );
      if (current !== sequence.current) return;
      const next = { number, cursor, result, revision };
      cache.delete(key);
      cache.set(key, next);
      if (cache.size > PAGES_KEPT) cache.delete(cache.keys().next().value!);
      setSaved(next);
    } catch (cause) {
      if (current === sequence.current)
        setError(
          cause instanceof Error ? cause.message : "Cannot load history.",
        );
    } finally {
      if (current === sequence.current) setPendingRequest(0);
    }
  };
  useEffect(() => {
    const existing = cache.get(key);
    setSaved(existing);
    setPendingRequest(0);
    setError("");
    if (!existing) void load(1);
    else if (existing.revision !== revision)
      void load(
        resetOnRevision ? 1 : existing.number,
        resetOnRevision ? undefined : existing.cursor,
      );
    return () => {
      sequence.current++;
    };
    // The serialized query identifies the complete request and cached traversal.
    // oxlint-disable-next-line react-hooks/exhaustive-deps
  }, [key, request, cache]);
  const lastRevision = useRef(revision);
  useEffect(() => {
    if (lastRevision.current === revision) return;
    lastRevision.current = revision;
    if (saved && !pending)
      void load(
        resetOnRevision ? 1 : saved.number,
        resetOnRevision ? undefined : saved.cursor,
      );
    // Refresh the visible traversal after a committed workspace change.
    // oxlint-disable-next-line react-hooks/exhaustive-deps
  }, [revision]);
  const result = saved?.result as Page<T> | undefined;
  const paged = Boolean(
    result &&
    (!compactControls ||
      saved!.number > 1 ||
      result.previousCursor ||
      result.nextCursor),
  );
  const refreshInToolbar = refreshTarget !== undefined;
  return (
    <>
      {result && refreshTarget
        ? createPortal(
            <ControlTooltip label="Refresh">
              <Button
                variant="secondary"
                shape="square"
                aria-label={`Refresh ${kind}s`}
                disabled={pending}
                onClick={() => void load(1)}
              >
                <RefreshIcon aria-hidden="true" />
              </Button>
            </ControlTooltip>,
            refreshTarget,
          )
        : null}
      {pending && placeholder ? (
        <Waiting
          key={pendingRequest}
          retry={() =>
            void load(attempt.current.number, attempt.current.cursor, true)
          }
        />
      ) : null}
      {error ? (
        <div role="alert" className="actions">
          <span>{error}</span>
          <Button
            aria-label="Retry history"
            variant="secondary"
            onClick={() =>
              void load(attempt.current.number, attempt.current.cursor)
            }
          >
            Retry
          </Button>
        </div>
      ) : null}
      {result
        ? result.items.length
          ? children(result.items, result)
          : empty
        : error
          ? null
          : (placeholder ?? <div role="status">Loading…</div>)}
      {result && (paged || !refreshInToolbar) ? (
        <div
          className={`actions history-controls${compactControls ? " compact-history-controls" : ""}`}
          role="group"
          aria-label={`${kind} history`}
          aria-busy={pending}
        >
          {paged ? (
            <>
              <Button
                variant="secondary"
                disabled={pending || !result.previousCursor}
                aria-label={`Previous ${kind}s`}
                onClick={() =>
                  void load(
                    Math.max(1, saved!.number - 1),
                    result.previousCursor!,
                  )
                }
              >
                Previous
              </Button>
              <span>Page {saved!.number}</span>
              <Button
                variant="secondary"
                disabled={pending || !result.nextCursor}
                aria-label={`Next ${kind}s`}
                onClick={() => void load(saved!.number + 1, result.nextCursor!)}
              >
                Next
              </Button>
            </>
          ) : null}
          {refreshInToolbar ? null : (
            <Button
              variant="secondary"
              disabled={pending}
              onClick={() => void load(1)}
            >
              Refresh
            </Button>
          )}
        </div>
      ) : null}
    </>
  );
}

export function HistorySelect({
  kind,
  request,
  query = {},
  value,
  onChange,
  label,
  arc = false,
  initialItems,
  optional = false,
}: {
  kind: "project" | "finding";
  request: RequestFn;
  query?: Record<string, unknown>;
  value: string;
  onChange: (value: string) => void;
  label: string;
  /** Beside the console's own controls. */
  arc?: boolean;
  initialItems: Record<string, string>;
  optional?: boolean;
}) {
  const [search, setSearch] = useState("");
  const [open, setOpen] = useState(false);
  const [chosen, setChosen] = useState<Record<string, string>>({});
  useEffect(() => {
    if (kind !== "project" || !value || initialItems[value] || chosen[value])
      return;
    let active = true;
    void request<{ name: string }>(`/api/projects/${value}`)
      .then((project) => {
        if (active) setChosen({ [value]: project.name });
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [kind, value, initialItems, chosen, request]);
  const select = (id: string, name: string) => {
    setChosen({ [id]: name });
    onChange(id);
    setOpen(false);
  };
  const items = {
    ...(optional ? { "": "All projects" } : {}),
    ...initialItems,
    ...chosen,
    __history__: `Search all ${kind}s`,
  };
  const pick = (id: unknown) => {
    const next = String(id || "");
    if (next === "__history__") setOpen(true);
    else onChange(next);
  };
  return (
    <div className="history-select">
      {arc ? (
        <ArcSelect
          label={label}
          placeholder={label}
          value={value || null}
          items={items}
          onValueChange={pick}
        />
      ) : (
        <Select
          aria-label={label}
          label={label === "Filter by project" ? undefined : label}
          placeholder={optional ? "All projects" : label}
          value={value || null}
          items={items}
          onValueChange={pick}
        />
      )}
      {open ? (
        <div className="options-panel history-picker">
          <Input
            aria-label={`Search ${kind}s`}
            placeholder={`Search ${kind}s`}
            value={search}
            onValueChange={setSearch}
          />
          <PagedHistory<{ id: string; name?: string; title?: string }>
            kind={kind}
            request={request}
            query={{ ...query, search }}
            empty={<span>No matching {kind}s.</span>}
          >
            {(items) => (
              <div className="record-list">
                {items.map((item) => (
                  <Button
                    key={item.id}
                    variant="secondary"
                    onClick={() =>
                      select(item.id, item.name || item.title || item.id)
                    }
                  >
                    {item.name || item.title || item.id}
                  </Button>
                ))}
              </div>
            )}
          </PagedHistory>
          <Button variant="secondary" onClick={() => setOpen(false)}>
            Cancel
          </Button>
        </div>
      ) : null}
    </div>
  );
}
