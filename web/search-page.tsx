import { isSearchPath } from "../src/page-address.ts";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactNode,
} from "react";
import type { RunOutcome } from "../src/agent-status.ts";
import type { Agent, Project } from "../src/domain.ts";
import { searchPath } from "./workspace-api.ts";
import { replaceAddress } from "./address.ts";
import { Button } from "./arc/button.tsx";
import { EmptyState } from "./arc/empty-state.tsx";
import { SearchField } from "./uiarc/search-field/search-field";
import { FilterChips } from "./filter-chips.tsx";
import { FilterTabs } from "./filter-tabs.tsx";
import { findingHref } from "./finding-address.ts";
import { FindingRowsPlaceholder } from "./finding-list-placeholder.tsx";
import { findingAge, FindingList } from "./finding-list.tsx";
import { openFindingsRoute } from "./finding-view-memory.ts";
import type { Page } from "./history.tsx";
import { AgentIcon, FolderIcon, SearchIcon, WarningIcon } from "./icons.tsx";
import {
  date,
  type FindingQueue,
  type FindingQueueItem,
  type RequestFn,
  type RunSummary,
} from "./model.ts";
import { rememberSearch } from "./last-search.ts";
import {
  chooseType,
  findingFilters,
  readSearch,
  runStatuses,
  SEARCH_LENGTH,
  searchHref,
  type Search,
} from "./search-address.ts";
import {
  SearchFilterMenu,
  searchChips,
  useFilterNames,
} from "./search-filters.tsx";
import { matches, matchParts, matchSnippet } from "./search-match.ts";
import { useTypingDelay } from "./typing-delay.ts";
import { KINDS, NAMES, TYPES, type Kind } from "./search-types.ts";
import { SlowNotice, useSlow } from "./loading.tsx";

// How many of each type fit beside the others, and how many when it is alone.
const FEW = 5;
const MANY = 25;

type FoundAgent = Agent & { projectName?: string };
type Row = { id: string; href: string } & (
  | { kind: "finding"; item: FindingQueueItem }
  | { kind: "agent"; item: FoundAgent }
  | { kind: "run"; item: RunSummary }
  | { kind: "project"; item: Project }
);
type Found = {
  rows: Row[];
  /** Names and order of the finding states. */
  workflow?: FindingQueue["workflow"];
  /** Reads what follows; absent at the end. */
  next?: { page?: number; cursor?: string };
  error?: string;
};
type Results = Search & {
  /** The address of the search these answer. */
  href: string;
  found: Partial<Record<Kind, Found>>;
};

function appendPage(before: Found, more: Found): Found {
  const known = new Set(before.rows.map((row) => row.id));
  return {
    ...more,
    rows: [...before.rows, ...more.rows.filter((row) => !known.has(row.id))],
  };
}

// Remember the position, never the records. Back reads the pages again
// with the permissions of the workspace that is open now.
let lastResult:
  | { href: string; target: string; kind: Kind; pages: number }
  | undefined;

function onSearchPage() {
  return (
    /^#search(\?|$)/.test(location.hash) ||
    (isSearchPath(location.pathname) && !location.hash)
  );
}

/** Everything in the workspace that the person may see, by what is typed. */
export function SearchPage({
  request,
  owner,
  unreadMarks,
  describeRun,
}: {
  request: RequestFn;
  /** The open workspace. */
  owner?: string;
  unreadMarks: boolean;
  describeRun: (run: RunSummary) => { outcome: RunOutcome; text: string };
}) {
  const [search, setSearch] = useState(() => readSearch(window.location.hash));
  const [results, setResults] = useState<Results>();
  const [attempt, setAttempt] = useState(0);
  const [adding, setAdding] = useState(false);
  // Reached with a key, not by opening the page or a click.
  const [byKey, setByKey] = useState(false);
  const page = useRef<HTMLElement>(null);
  const field = useRef<HTMLInputElement>(null);
  const filterTrigger = useRef<HTMLButtonElement>(null);
  // Enter pressed before the results came opens the first one when they do.
  const openFirst = useRef(false);
  const latest = useRef(0);
  const href = searchHref(search);
  const restore = useRef(lastResult?.href === href ? lastResult : undefined);
  // The search as its address holds it: the same until something changes it.
  const asked = useMemo(() => readSearch(href), [href]);
  const { query, type, filters } = asked;
  const filtered = Object.keys(filters).length > 0;
  const {
    names,
    failure: filterError,
    pending: loadingFilters,
    load,
  } = useFilterNames(request, filters);
  const delay = useTypingDelay(query, 200);
  const settled = results?.href === href;
  const slow = useSlow(!!query && !settled);

  useLayoutEffect(() => {
    // Keys can arrive between the first render and the field taking focus.
    window.dispatchEvent(new Event("lux:search-ready"));
    const current = readSearch(window.location.hash);
    setSearch((initial) =>
      initial.query === current.query ? initial : current,
    );
    field.current?.focus({ preventScroll: true });
  }, []);
  useEffect(() => {
    const read = () => {
      if (!onSearchPage()) return;
      openFirst.current = false;
      setSearch(readSearch(window.location.hash));
      field.current?.focus({ preventScroll: true });
    };
    window.addEventListener("hashchange", read);
    return () => window.removeEventListener("hashchange", read);
  }, []);
  useEffect(() => {
    // Forward can reopen the result without another click on its link.
    // Keep its position until the search itself changes.
    if (lastResult?.href !== href) lastResult = undefined;
    rememberSearch(href);
    // Keep the words in the fragment, including on a reload.
    const address = searchPath() + (href === "#search" ? "" : href);
    if (
      onSearchPage() &&
      window.location.pathname + window.location.hash !== address
    )
      replaceAddress(address);
  }, [href]);

  const read = useCallback(
    async (
      kind: Kind,
      { query: text, filters }: Search,
      pageSize: number,
      next?: Found["next"],
    ): Promise<Found> => {
      if (kind === "finding") {
        const number = next?.page ?? 1;
        const queue = await request<FindingQueue>(
          "/api/findings/search",
          "POST",
          {
            ...findingFilters(filters),
            search: text,
            page: number,
            pageSize,
            snooze: "all",
            includeClosed: true,
          },
        );
        return {
          rows: queue.items.map((item) => ({
            kind,
            item,
            id: item.id,
            href: findingHref(item.id),
          })),
          workflow: queue.workflow,
          next:
            queue.total > number * pageSize ? { page: number + 1 } : undefined,
        };
      }
      const history = await request<Page<unknown>>(
        "/api/history/search",
        "POST",
        {
          kind,
          search: text,
          pageSize,
          projectId: filters.project,
          runOutcomes:
            kind === "run" && filters.status
              ? runStatuses[filters.status].outcomes
              : undefined,
          ...(next?.cursor ? { cursor: next.cursor } : {}),
        },
      );
      return {
        rows: history.items.map((value) => {
          if (kind === "agent") {
            const item = value as FoundAgent;
            return { kind, item, id: item.id, href: `#agent/${item.id}` };
          }
          if (kind === "run") {
            const item = value as RunSummary;
            return { kind, item, id: item.id, href: `#run/${item.id}` };
          }
          const item = value as Project;
          return {
            kind,
            item,
            id: item.id,
            href: `#${openFindingsRoute({ id: item.id, owner })}`,
          };
        }),
        next: history.nextCursor ? { cursor: history.nextCursor } : undefined,
      };
    },
    [request, owner],
  );

  // A retry on Back resumes at the failed page and continues to the saved row.
  const readMore = useCallback(
    async (kind: Kind, before: Found, count: number, turn: number) => {
      let found = before;
      for (let n = 0; n < count && found.next && turn === latest.current; n++) {
        try {
          found = appendPage(found, await read(kind, asked, MANY, found.next));
        } catch (cause) {
          return {
            ...found,
            error: cause instanceof Error ? cause.message : "Cannot reach Lux.",
          };
        }
      }
      return found;
    },
    [asked, read],
  );

  useEffect(() => {
    const turn = ++latest.current;
    if (restore.current?.href !== href) restore.current = undefined;
    setAdding(false);
    if (!query) {
      // The next words start from a blank page, not from older results.
      setResults(undefined);
      return;
    }
    const initial = async (kind: Kind) => {
      const found = await read(kind, asked, type === "all" ? FEW : MANY);
      if (kind !== type || restore.current?.kind !== kind) return found;
      return readMore(kind, found, restore.current.pages - 1, turn);
    };
    const timer = window.setTimeout(() => {
      const kinds = type === "all" ? KINDS : [type];
      void Promise.all(
        kinds.map((kind) =>
          initial(kind).catch((cause: unknown): Found => ({
            rows: [],
            error: cause instanceof Error ? cause.message : "Cannot reach Lux.",
          })),
        ),
      ).then((found) => {
        if (turn !== latest.current) return;
        setResults({
          ...asked,
          href,
          found: Object.fromEntries(
            kinds.map((kind, index) => [kind, found[index]!]),
          ),
        });
      });
    }, delay());
    return () => {
      latest.current++;
      window.clearTimeout(timer);
    };
  }, [asked, href, query, type, attempt, read, readMore, delay]);

  const links = () => [
    ...(page.current?.querySelectorAll<HTMLElement>("[data-search-row]") ?? []),
  ];
  useEffect(() => {
    if (!settled || !openFirst.current) return;
    openFirst.current = false;
    links()[0]?.click();
  }, [settled]);
  const focusRow = (link: HTMLElement) => {
    link.focus({ preventScroll: true });
    const row = link.closest("li");
    if (!row) return;
    row.scrollIntoView({ block: "nearest" });
    const bar = page.current?.querySelector(".search-page-top");
    if (
      bar &&
      row.getBoundingClientRect().top < bar.getBoundingClientRect().bottom
    )
      row.scrollIntoView({ block: "center" });
  };
  useEffect(() => {
    if (
      !settled ||
      !restore.current ||
      results.found[restore.current.kind]?.error
    )
      return;
    const { target } = restore.current;
    restore.current = undefined;
    const link = links().find((link) => link.getAttribute("href") === target);
    if (
      link &&
      (document.activeElement === field.current ||
        document.activeElement === document.body)
    )
      focusRow(link);
  }, [settled, results]);
  const move = (event: KeyboardEvent) => {
    const by = { ArrowDown: 1, ArrowUp: -1 }[event.key];
    if (!by || event.altKey || event.ctrlKey || event.metaKey) return;
    const rows = links();
    const at = rows.indexOf(event.target as HTMLElement);
    const typing = event.target === field.current;
    if ((!typing && at < 0) || (typing && by < 0)) return;
    event.preventDefault();
    // Rows still on screen from older words are not what was asked for.
    if (typing && !settled) return;
    const next = at + by;
    if (next < 0) {
      field.current?.focus();
      setByKey(true);
    } else {
      const link = rows[next];
      if (link) focusRow(link);
    }
  };
  const change = (next: Search) => {
    openFirst.current = false;
    setSearch(next);
  };
  const chips = searchChips(search, names, (next) => {
    change(next);
    // The chip that was pressed is gone.
    filterTrigger.current?.focus();
  });
  const clearFilters = () => {
    change({ ...search, filters: {} });
    filterTrigger.current?.focus();
  };
  const addMore = async (kind: Kind) => {
    const before = results?.found[kind];
    if (!before?.next || adding) return;
    const turn = latest.current;
    setAdding(true);
    const count =
      restore.current?.kind === kind
        ? restore.current.pages - Math.ceil(before.rows.length / MANY)
        : 1;
    const after = await readMore(kind, before, count, turn);
    if (turn !== latest.current) return;
    setAdding(false);
    setResults(
      (previous) =>
        previous && {
          ...previous,
          found: { ...previous.found, [kind]: after },
        },
    );
  };

  const kinds = type === "all" ? KINDS : [type];
  const groups = query
    ? kinds.flatMap((kind) => {
        const found = results?.found[kind];
        return found && (found.rows.length || found.error)
          ? [{ kind, found }]
          : [];
      })
    : [];
  const count = groups.reduce((sum, { found }) => sum + found.rows.length, 0);
  const failed =
    settled && kinds.every((kind) => results.found[kind]?.error) && !count;

  return (
    // The page's own keys: arrows walk from the field through the results.
    // oxlint-disable-next-line jsx-a11y/no-noninteractive-element-interactions
    <section
      ref={page}
      className="finding-inbox search-page"
      aria-labelledby="search-title"
      data-refreshing={(!!results && !settled) || undefined}
      data-inbox-ready={!query || settled ? true : undefined}
      onKeyDown={move}
      onKeyUp={(event) => {
        if (event.key === "Tab" && event.target === field.current)
          setByKey(true);
      }}
      onBlur={() => setByKey(false)}
    >
      <h1 id="search-title" className="sr-only">
        Search
      </h1>
      <div
        className="search-page-top"
        role="search"
        data-by-key={byKey || undefined}
      >
        <SearchField
          hideLabel
          ref={field}
          label="Search this workspace"
          placeholder="Search this workspace"
          maxLength={SEARCH_LENGTH}
          value={search.query}
          onValueChange={(value) => change({ ...search, query: value })}
          onKeyDown={(event) => {
            if (event.key !== "Enter" || event.nativeEvent.isComposing) return;
            event.preventDefault();
            // What is in the field decides, not what was last drawn.
            const typed = { ...search, query: event.currentTarget.value };
            if (!typed.query.trim()) return;
            if (results?.href === searchHref(typed)) links()[0]?.click();
            else openFirst.current = true;
          }}
        />
        <div className="search-page-filters">
          <FilterTabs
            label="Show"
            variant="pills"
            value={type}
            options={TYPES}
            onChange={(value) => change(chooseType(search, value))}
          />
          <SearchFilterMenu
            search={search}
            change={change}
            names={names}
            failure={filterError}
            pending={loadingFilters}
            load={load}
            trigger={filterTrigger}
          />
        </div>
        <FilterChips chips={chips} clear={clearFilters} />
      </div>
      <p role="status" className="sr-only">
        {query && settled && !failed
          ? `${count} ${count === 1 ? "result" : "results"} shown`
          : ""}
      </p>
      {slow ? (
        <SlowNotice retry={() => setAttempt((value) => value + 1)} />
      ) : null}
      {!query ? null : !results ? (
        <FindingRowsPlaceholder label="Searching" />
      ) : failed ? (
        <EmptyState
          role="alert"
          icon={<WarningIcon size={20} />}
          title="Can't search"
          action={
            <Button onClick={() => setAttempt((value) => value + 1)}>
              Try again
            </Button>
          }
        >
          {results.found[kinds[0]]?.error}
        </EmptyState>
      ) : settled && !groups.length ? (
        <EmptyState
          icon={<SearchIcon size={20} />}
          title={`Nothing matches “${query}”`}
          action={
            filtered ? (
              <Button onClick={clearFilters}>Clear filters</Button>
            ) : type === "all" ? undefined : (
              <Button onClick={() => change(chooseType(search, "all"))}>
                Search everything
              </Button>
            )
          }
        >
          {type === "all" && !filtered
            ? "Check the spelling, or try fewer words."
            : `No ${type === "all" ? "results" : NAMES[type].toLowerCase()} match${filtered ? " these filters" : ""}.`}
        </EmptyState>
      ) : !groups.length ? (
        <FindingRowsPlaceholder label="Searching" />
      ) : (
        <div
          className="finding-inbox-list"
          inert={!settled}
          aria-busy={!settled || undefined}
        >
          {groups.map(({ kind, found }) => (
            <section
              key={kind}
              aria-labelledby={`search-${kind}`}
              onClickCapture={(event) => {
                if (
                  event.ctrlKey ||
                  event.metaKey ||
                  event.shiftKey ||
                  event.altKey
                )
                  return;
                const target = (event.target as Element)
                  .closest("a[data-search-row]")
                  ?.getAttribute("href");
                if (target)
                  lastResult = {
                    href,
                    target,
                    kind,
                    pages: Math.ceil(found.rows.length / MANY),
                  };
              }}
            >
              <header className="search-group">
                <h2 id={`search-${kind}`}>{NAMES[kind]}</h2>
                {type === "all" && found.next ? (
                  <Button
                    variant="ghost"
                    size="sm"
                    aria-label={`Show all ${NAMES[kind].toLowerCase()}`}
                    onClick={() => {
                      change(chooseType(search, kind));
                      field.current?.focus();
                    }}
                  >
                    Show all
                  </Button>
                ) : null}
              </header>
              {found.rows.length ? (
                kind === "finding" ? (
                  <FindingList
                    items={found.rows.flatMap((row) =>
                      row.kind === "finding" ? [row.item] : [],
                    )}
                    workflow={found.workflow ?? []}
                    unreadMarks={unreadMarks}
                    match={{
                      mark: (text) => (
                        <Marked text={text} query={results.query} />
                      ),
                      detail: (item, area) => (
                        <FindingMatch
                          item={item}
                          area={area}
                          query={results.query}
                        />
                      ),
                    }}
                  />
                ) : (
                  <ul className="finding-list">
                    {found.rows.map((row) =>
                      row.kind === "finding" ? null : (
                        <FoundRow
                          key={row.id}
                          row={row}
                          query={results.query}
                          describeRun={describeRun}
                        />
                      ),
                    )}
                  </ul>
                )
              ) : null}
              {found.error ? (
                <div className="inbox-feedback search-failed" role="alert">
                  <p>
                    {NAMES[kind]} could not be searched. {found.error}
                  </p>
                  <Button
                    size="sm"
                    disabled={adding}
                    onClick={() => {
                      if (found.next) void addMore(kind);
                      else setAttempt((value) => value + 1);
                    }}
                  >
                    Try again
                  </Button>
                </div>
              ) : null}
              {type === kind && found.next && settled && !found.error ? (
                <div className="search-more">
                  <Button disabled={adding} onClick={() => void addMore(kind)}>
                    {adding ? "Loading…" : "Show more"}
                  </Button>
                </div>
              ) : null}
            </section>
          ))}
        </div>
      )}
    </section>
  );
}

function Marked({ text, query }: { text: string; query: string }) {
  return matchParts(text, query).map((part, index) =>
    index % 2 ? <mark key={index}>{part}</mark> : part,
  );
}

function FindingMatch({
  item,
  area,
  query,
}: {
  item: FindingQueueItem;
  area: string;
  query: string;
}) {
  const tag = item.tags?.find((value) => matches(value, query));
  // Where the words are, when the title and page on the row don't have them.
  const elsewhere =
    matches(item.title, query) || matches(area, query)
      ? undefined
      : matches(item.code, query)
        ? item.code
        : (tag ??
          (matches(item.surface, query)
            ? matchSnippet(item.surface, query)
            : matchSnippet(item.actual, query)));
  return elsewhere ? (
    <span className="search-detail">
      <Marked text={elsewhere} query={query} />
    </span>
  ) : null;
}

/** One result in the look of its own list, with what matched in it. */
function FoundRow({
  row,
  query,
  describeRun,
}: {
  row: Exclude<Row, { kind: "finding" }>;
  query: string;

  describeRun: (run: RunSummary) => { outcome: RunOutcome; text: string };
}) {
  const shared = { href: row.href, query };
  if (row.kind === "agent") {
    const { item } = row;
    return (
      <ResultRow
        {...shared}
        closed={!!item.archivedAt}
        lead={<AgentIcon />}
        title={item.name}
        detail={
          matches(item.name, query) ? undefined : matchSnippet(item.task, query)
        }
        facts={
          <span className="finding-list-area">
            {item.archivedAt ? "Archived" : item.projectName}
          </span>
        }
        at={item.createdAt}
      />
    );
  }
  if (row.kind === "run") {
    const { item } = row;
    const { outcome, text } = describeRun(item);
    return (
      <ResultRow
        {...shared}
        lead={
          <i className="run-mark" data-outcome={outcome} aria-hidden="true" />
        }
        title={item.agentName}
        facts={
          <span className="finding-list-area" title={text}>
            <Marked text={text} query={query} />
          </span>
        }
        at={item.createdAt}
      />
    );
  }
  return (
    <ResultRow
      {...shared}
      lead={<FolderIcon />}
      title={row.item.name}
      facts={
        <span className="finding-list-area">
          <Marked
            text={row.item.origin.replace(/^https?:\/\//, "")}
            query={query}
          />
        </span>
      }
    />
  );
}

function ResultRow({
  href,
  lead,
  title,
  query,
  detail,
  facts,
  at,
  closed,
}: {
  href: string;
  lead: ReactNode;
  title: string;
  query: string;
  detail?: string;
  facts?: ReactNode;
  at?: string;
  closed?: boolean;
}) {
  return (
    <li className="finding-list-row" data-closed={closed || undefined}>
      <span className="finding-list-dot" />
      <span className="finding-list-title">
        <a data-search-row href={href} title={title}>
          <Marked text={title} query={query} />
          {detail ? (
            <span className="search-detail">
              <Marked text={detail} query={query} />
            </span>
          ) : null}
        </a>
      </span>
      <span className="finding-list-state">{lead}</span>
      {facts ? <span className="finding-list-facts">{facts}</span> : null}
      {at ? (
        <time className="finding-list-age" dateTime={at} title={date(at)}>
          {findingAge(at)}
        </time>
      ) : null}
    </li>
  );
}
