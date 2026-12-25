import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactNode,
} from "react";
import type { RunOutcome } from "../src/agent-status.ts";
import type { Agent, Project } from "../src/domain.ts";
import { Button } from "./arc/button.tsx";
import { EmptyState } from "./arc/empty-state.tsx";
import { SearchField } from "./arc/field.tsx";
import { FilterTabs } from "./filter-tabs.tsx";
import { findingHref } from "./finding-address.ts";
import { FindingRowsPlaceholder } from "./finding-list-placeholder.tsx";
import { findingAge, findingArea, findingState } from "./finding-list.tsx";
import { FindingStateMark } from "./finding-state-mark.tsx";
import { openFindingsRoute } from "./finding-view-memory.ts";
import type { Page } from "./history.tsx";
import {
  AgentIcon,
  FolderIcon,
  HistoryIcon,
  SearchIcon,
  WarningIcon,
} from "./icons.tsx";
import {
  date,
  type FindingQueue,
  type FindingQueueItem,
  type RequestFn,
  type RunSummary,
} from "./model.ts";
import {
  clearSearches,
  recentSearches,
  saveSearch,
} from "./recent-searches.ts";
import {
  readSearch,
  rememberSearch,
  SEARCH_LENGTH,
  searchHref,
  type Search,
  type SearchType,
} from "./search-address.ts";
import { matches, matchParts, matchSnippet } from "./search-match.ts";
import { SeverityMark } from "./severity-mark.tsx";
import { useTypingDelay } from "./typing-delay.ts";

type Kind = Exclude<SearchType, "all">;
const KINDS = ["finding", "agent", "run", "project"] as const;
const NAMES: Record<Kind, string> = {
  finding: "Findings",
  agent: "Agents",
  run: "Runs",
  project: "Projects",
};
const TYPES = [
  ["all", "All"],
  ...KINDS.map((kind) => [kind, NAMES[kind]] as const),
] as const;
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
type Results = Search & { found: Partial<Record<Kind, Found>> };

/** Everything in the workspace that the person may see, by what is typed. */
export function SearchPage({
  request,
  scope,
  owner,
  describeRun,
}: {
  request: RequestFn;
  /** The person and workspace whose recent searches these are. */
  scope?: string;
  /** The open workspace. */
  owner?: string;
  describeRun: (run: RunSummary) => { outcome: RunOutcome; text: string };
}) {
  const [search, setSearch] = useState(() => readSearch(window.location.hash));
  const [results, setResults] = useState<Results>();
  const [attempt, setAttempt] = useState(0);
  const [adding, setAdding] = useState(false);
  const [recent, setRecent] = useState<string[]>([]);
  const page = useRef<HTMLElement>(null);
  const field = useRef<HTMLInputElement>(null);
  // Enter pressed before the results came opens the first one when they do.
  const openFirst = useRef(false);
  const latest = useRef(0);
  const query = search.query.trim();
  const { type } = search;
  const delay = useTypingDelay(query, 200);
  const settled =
    !!results && results.query === query && results.type === search.type;

  useEffect(() => {
    if (scope) setRecent(recentSearches(scope));
  }, [scope]);
  useEffect(() => field.current?.focus({ preventScroll: true }), []);
  useEffect(() => {
    const read = () => {
      if (!/^#search(\?|$)/.test(window.location.hash)) return;
      setSearch(readSearch(window.location.hash));
      field.current?.focus({ preventScroll: true });
    };
    window.addEventListener("hashchange", read);
    return () => window.removeEventListener("hashchange", read);
  }, []);
  useEffect(() => {
    const href = searchHref({ query, type });
    rememberSearch(href);
    if (
      window.location.hash !== href &&
      /^#search(\?|$)/.test(window.location.hash)
    )
      window.history.replaceState(window.history.state, "", href);
  }, [query, type]);

  const read = useCallback(
    async (
      kind: Kind,
      text: string,
      pageSize: number,
      next?: Found["next"],
    ): Promise<Found> => {
      if (kind === "finding") {
        const number = next?.page ?? 1;
        const queue = await request<FindingQueue>(
          "/api/findings/search",
          "POST",
          {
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

  useEffect(() => {
    const turn = ++latest.current;
    setAdding(false);
    if (!query) return;
    const timer = window.setTimeout(() => {
      const kinds = type === "all" ? KINDS : [type];
      void Promise.all(
        kinds.map((kind) =>
          read(kind, query, type === "all" ? FEW : MANY).catch(
            (cause: unknown): Found => ({
              rows: [],
              error:
                cause instanceof Error ? cause.message : "Cannot reach Lux.",
            }),
          ),
        ),
      ).then((found) => {
        if (turn !== latest.current) return;
        setResults({
          query,
          type,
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
  }, [query, type, attempt, read, delay]);

  const remember = () => {
    if (!scope || !query) return;
    saveSearch(scope, query);
    setRecent(recentSearches(scope));
  };
  const links = () => [
    ...(page.current?.querySelectorAll<HTMLElement>("[data-search-row]") ?? []),
  ];
  useEffect(() => {
    if (!settled || !openFirst.current) return;
    openFirst.current = false;
    links()[0]?.click();
  }, [settled]);
  const move = (event: KeyboardEvent) => {
    const by = { ArrowDown: 1, ArrowUp: -1 }[event.key];
    if (!by || event.altKey || event.ctrlKey || event.metaKey) return;
    const rows = links();
    const at = rows.indexOf(event.target as HTMLElement);
    const typing = event.target === field.current;
    if ((!typing && at < 0) || (typing && by < 0)) return;
    event.preventDefault();
    const next = at + by;
    if (next < 0) field.current?.focus();
    else {
      rows[next]?.focus({ preventScroll: true });
      rows[next]?.closest("li")?.scrollIntoView({ block: "nearest" });
    }
  };
  const change = (next: Partial<Search>) => {
    openFirst.current = false;
    setSearch((previous) => ({ ...previous, ...next }));
  };
  const addMore = async (kind: Kind) => {
    const before = results?.found[kind];
    if (!before?.next || adding) return;
    const turn = latest.current;
    setAdding(true);
    let after: Found;
    try {
      const more = await read(kind, query, MANY, before.next);
      const known = new Set(before.rows.map((row) => row.id));
      after = {
        ...more,
        rows: [
          ...before.rows,
          ...more.rows.filter((row) => !known.has(row.id)),
        ],
      };
    } catch (cause) {
      after = {
        ...before,
        error: cause instanceof Error ? cause.message : "Cannot reach Lux.",
      };
    }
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
      data-inbox-ready={!query || settled ? true : undefined}
      onKeyDown={move}
    >
      <header className="page-top">
        <h1 id="search-title">Search</h1>
      </header>
      <div className="search-page-top" role="search">
        <SearchField
          inputRef={field}
          label="Search this workspace"
          placeholder="Search"
          maxLength={SEARCH_LENGTH}
          value={search.query}
          onValueChange={(value) => change({ query: value })}
          onKeyDown={(event) => {
            if (event.key !== "Enter" || event.nativeEvent.isComposing) return;
            event.preventDefault();
            if (!query) return;
            if (settled) links()[0]?.click();
            else openFirst.current = true;
          }}
        />
        <FilterTabs
          label="Show"
          variant="pills"
          value={type}
          options={TYPES}
          onChange={(value) => change({ type: value })}
        />
      </div>
      <p role="status" className="sr-only">
        {query && settled && !failed
          ? `${count} ${count === 1 ? "result" : "results"} shown`
          : ""}
      </p>
      {!query ? (
        recent.length ? (
          <section aria-labelledby="recent-searches">
            <header className="search-group">
              <h2 id="recent-searches">Recent searches</h2>
              <Button
                variant="ghost"
                size="sm"
                onClick={() => {
                  if (scope) clearSearches(scope);
                  setRecent([]);
                  field.current?.focus();
                }}
              >
                Clear history
              </Button>
            </header>
            <ul className="finding-list">
              {recent.map((text) => (
                <ResultRow
                  key={text}
                  href={searchHref({ query: text, type })}
                  lead={<HistoryIcon />}
                  title={text}
                />
              ))}
            </ul>
          </section>
        ) : (
          <EmptyState
            icon={<SearchIcon size={20} />}
            title="Search this workspace"
          >
            Find a finding by its title, page, tag or code, or an agent, run or
            project by name.
          </EmptyState>
        )
      ) : !results ? (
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
            type === "all" ? undefined : (
              <Button onClick={() => change({ type: "all" })}>
                Search everything
              </Button>
            )
          }
        >
          {type === "all"
            ? "Check the spelling, or try fewer words."
            : `No ${NAMES[type].toLowerCase()} match.`}
        </EmptyState>
      ) : !groups.length ? (
        <FindingRowsPlaceholder label="Searching" />
      ) : (
        <div className="finding-inbox-list" aria-busy={!settled || undefined}>
          {groups.map(({ kind, found }) => (
            <section key={kind} aria-labelledby={`search-${kind}`}>
              <header className="search-group">
                <h2 id={`search-${kind}`}>{NAMES[kind]}</h2>
                {type === "all" && found.next ? (
                  <Button
                    variant="ghost"
                    size="sm"
                    aria-label={`Show all ${NAMES[kind].toLowerCase()}`}
                    onClick={() => {
                      change({ type: kind });
                      field.current?.focus();
                    }}
                  >
                    Show all
                  </Button>
                ) : type === "finding" ? (
                  <a
                    className="search-group-link"
                    href={`#${openFindingsRoute(undefined, results.query, owner)}`}
                    onClick={remember}
                  >
                    Filter in Findings
                  </a>
                ) : null}
              </header>
              {found.rows.length ? (
                <ul className="finding-list">
                  {found.rows.map((row) => (
                    <FoundRow
                      key={row.id}
                      row={row}
                      query={results.query}
                      workflow={found.workflow ?? []}
                      describeRun={describeRun}
                      onOpen={remember}
                    />
                  ))}
                </ul>
              ) : null}
              {found.error ? (
                <div className="inbox-feedback search-failed" role="alert">
                  <p>
                    {NAMES[kind]} could not be searched. {found.error}
                  </p>
                  <Button
                    size="sm"
                    onClick={() => setAttempt((value) => value + 1)}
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

/** One result in the look of its own list, with what matched in it. */
function FoundRow({
  row,
  query,
  workflow,
  describeRun,
  onOpen,
}: {
  row: Row;
  query: string;
  workflow: FindingQueue["workflow"];
  describeRun: (run: RunSummary) => { outcome: RunOutcome; text: string };
  onOpen: () => void;
}) {
  const shared = { href: row.href, query, onOpen };
  if (row.kind === "finding") {
    const { item } = row;
    const state = findingState(item, workflow);
    const area = findingArea(item.surface);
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
    return (
      <ResultRow
        {...shared}
        findingId={item.id}
        unread={!item.readAt}
        closed={!!state && state.category !== "open"}
        lead={
          <span role="img" aria-label={state?.name} title={state?.name}>
            <FindingStateMark state={state} workflow={workflow} />
          </span>
        }
        title={item.title}
        detail={elsewhere}
        facts={
          <>
            <SeverityMark level={item.severity} />
            <span className="finding-list-area" title={item.surface}>
              <Marked text={area} query={query} />
            </span>
          </>
        }
        at={item.createdAt}
      />
    );
  }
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
  query = "",
  detail,
  facts,
  at,
  findingId,
  unread,
  closed,
  onOpen,
}: {
  href: string;
  lead: ReactNode;
  title: string;
  query?: string;
  detail?: string;
  facts?: ReactNode;
  at?: string;
  findingId?: string;
  unread?: boolean;
  closed?: boolean;
  onOpen?: () => void;
}) {
  return (
    <li
      className="finding-list-row"
      data-finding-id={findingId}
      data-unread={unread || undefined}
      data-closed={closed || undefined}
    >
      <span className="finding-list-lead">
        {unread ? (
          <span className="unread-dot" role="img" aria-label="Unread" />
        ) : null}
        {lead}
      </span>
      <span className="finding-list-title">
        <a data-search-row href={href} title={title} onClick={onOpen}>
          <Marked text={title} query={query} />
          {detail ? (
            <span className="search-detail">
              <Marked text={detail} query={query} />
            </span>
          ) : null}
        </a>
      </span>
      {facts ? <span className="finding-list-facts">{facts}</span> : null}
      {at ? (
        <time className="finding-list-age" dateTime={at} title={date(at)}>
          {findingAge(at)}
        </time>
      ) : null}
    </li>
  );
}
