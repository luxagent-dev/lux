import { Input } from "@cloudflare/kumo/components/input";
import { Select } from "@cloudflare/kumo/components/select";
import {
  createContext,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { Button } from "@cloudflare/kumo/components/button";
import type { RequestFn } from "./model.ts";

type Page<T> = {
  items: T[];
  nextCursor: string | null;
  previousCursor: string | null;
};
type Saved = {
  revision?: string;
  number: number;
  cursor?: string;
  result: Page<unknown>;
};
const HistoryContext = createContext(new Map<string, Saved>());
export function HistoryProvider({
  scope,
  children,
}: {
  scope: string;
  children: ReactNode;
}) {
  const cache = useMemo(() => new Map<string, Saved>(), [scope]);
  return (
    <HistoryContext.Provider value={cache}>{children}</HistoryContext.Provider>
  );
}
export function PagedHistory<T>({
  kind,
  request,
  query = {},
  children,
  empty,
  revision,
  compactControls = false,
  resetOnRevision = false,
}: {
  compactControls?: boolean;
  resetOnRevision?: boolean;
  revision?: string;
  kind: "agent" | "run" | "project" | "finding";
  request: RequestFn;
  query?: Record<string, unknown>;
  children: (items: T[]) => ReactNode;
  empty?: ReactNode;
}) {
  const cache = useContext(HistoryContext);
  const key = JSON.stringify({ kind, ...query });
  const [saved, setSaved] = useState<Saved | undefined>(() => cache.get(key));
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const attempt = useRef({
    number: 1,
    cursor: undefined as string | undefined,
  });
  const sequence = useRef(0);
  const load = async (number: number, cursor?: string) => {
    const current = ++sequence.current;
    attempt.current = { number, cursor };
    setPending(true);
    setError("");
    try {
      const result = await request<Page<T>>("/api/history/search", "POST", {
        kind,
        ...JSON.parse(key),
        pageSize: 25,
        cursor,
      });
      if (current !== sequence.current) return;
      const next = { number, cursor, result, revision };
      cache.delete(key);
      cache.set(key, next);
      if (cache.size > 20) cache.delete(cache.keys().next().value!);
      setSaved(next);
    } catch (cause) {
      if (current === sequence.current)
        setError(
          cause instanceof Error ? cause.message : "Cannot load history.",
        );
    } finally {
      if (current === sequence.current) setPending(false);
    }
  };
  useEffect(() => {
    const existing = cache.get(key);
    setSaved(existing);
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
  return (
    <>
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
      {result ? (
        result.items.length ? (
          children(result.items)
        ) : (
          empty
        )
      ) : (
        <div role="status">Loading…</div>
      )}
      {result ? (
        <div
          className={`actions history-controls${compactControls ? " compact-history-controls" : ""}`}
          role="group"
          aria-label={`${kind} history`}
          aria-busy={pending}
        >
          {!compactControls ||
          saved!.number > 1 ||
          result.previousCursor ||
          result.nextCursor ? (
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
          <Button
            variant="secondary"
            disabled={pending}
            onClick={() => void load(1)}
          >
            Refresh
          </Button>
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
  initialItems,
  optional = false,
}: {
  kind: "project" | "finding";
  request: RequestFn;
  query?: Record<string, unknown>;
  value: string;
  onChange: (value: string) => void;
  label: string;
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
  return (
    <div className="history-select">
      <Select
        aria-label={label}
        label={label === "Filter by project" ? undefined : label}
        placeholder={optional ? "All projects" : label}
        value={value || null}
        items={{
          ...(optional ? { "": "All projects" } : {}),
          ...initialItems,
          ...chosen,
          __history__: `Search all ${kind}s`,
        }}
        onValueChange={(id) => {
          const next = String(id || "");
          if (next === "__history__") setOpen(true);
          else onChange(next);
        }}
      />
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
