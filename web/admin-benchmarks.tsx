"use client";
import { Panel, day, money } from "./benchmark-panel.tsx";
import { useSearchParams } from "next/navigation";
import {
  confirmedBug,
  decisionLabels,
  matchesBenchmark,
  benchmarkPeriods as periods,
  type Benchmarks,
  type BenchmarkFilters,
} from "../src/benchmark-inputs.ts";
import { adminRequest } from "./admin-form.tsx";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  Author,
  PlaceLink,
  PullName,
  benchmarkViews,
  placeUrl,
  readPlace,
  type Place,
} from "./benchmark-links.tsx";
import { PullView } from "./benchmark-pull.tsx";
import { Button } from "./arc/button.tsx";
import { EmptyState } from "./arc/empty-state.tsx";
import { SearchField } from "./arc/field.tsx";
import { Menu } from "./arc/menu.tsx";
import { FilterChips, type FilterChip } from "./filter-chips.tsx";
import { ArrowLeftIcon, FilterIcon, SearchIcon } from "./icons.tsx";
import { PullStatus } from "./pull-status.tsx";
import { AdminTabs, AdminValue } from "./admin-tabs.tsx";

type Key = "author" | "status" | "repository";
const names: Record<Key, string> = {
  author: "Author",
  status: "Status",
  repository: "Repository",
};
const statuses: Record<string, string> = {
  open: "Open",
  merged: "Merged",
  closed: "Closed",
  draft: "Draft",
};
const views = { all: "All", verified: "Verified", unconfirmed: "Unconfirmed" };
// Where the list was last left. It survives a visit to a run.
const LEFT_AT = "lux-benchmark-list";

// The address holds the view, filters and open pull request, so Back, Forward
// and a shared link all show the same thing.
function usePlace(initial: Place) {
  const [place, setPlace] = useState(initial);
  useEffect(() => {
    const read = () =>
      setPlace(readPlace(new URLSearchParams(location.search)));
    // Back can show the list again, and it can move before Forward returns to
    // the pull request. Only opening one from the list passes through go().
    const keep = () => {
      const params = new URLSearchParams(location.search);
      // Runs, projects and the overview scroll too, and aren't the list.
      if (
        (params.has("prs") || params.has("unconfirmed")) &&
        !params.has("pr") &&
        !params.has("run")
      )
        sessionStorage.setItem(LEFT_AT, String(window.scrollY));
    };
    window.addEventListener("popstate", read);
    window.addEventListener("scroll", keep, { passive: true });
    return () => {
      window.removeEventListener("popstate", read);
      window.removeEventListener("scroll", keep);
    };
  }, []);
  const go = useCallback((to: Place, replace = false) => {
    const from = readPlace(new URLSearchParams(location.search));
    if (!from.pr && to.pr)
      sessionStorage.setItem(LEFT_AT, String(window.scrollY));
    window.history[replace ? "replaceState" : "pushState"](
      null,
      "",
      placeUrl(to),
    );
    setPlace(to);
  }, []);
  const shown = useRef(place.pr);
  useLayoutEffect(() => {
    const before = shown.current;
    shown.current = place.pr;
    if (before === place.pr) return;
    if (!before || !window.matchMedia("(min-width: 1024px)").matches)
      window.scrollTo(
        0,
        place.pr ? 0 : Number(sessionStorage.getItem(LEFT_AT) ?? 0),
      );
    const row = document.querySelector<HTMLElement>(
      `[data-result="${CSS.escape(place.pr ?? before ?? "")}"]`,
    );
    if (place.pr)
      row?.closest("[role=row]")?.scrollIntoView({ block: "nearest" });
    else {
      window.scrollTo(0, Number(sessionStorage.getItem(LEFT_AT) ?? 0));
      row?.focus({ preventScroll: true });
    }
  }, [place.pr]);
  return [place, go] as const;
}

export default function AdminBenchmarks({
  data: initial,
  owner,
  csrf,
  canRead,
}: {
  data: Benchmarks;
  owner: string;
  csrf: string;
  canRead: boolean;
}) {
  const [data, setData] = useState(initial);
  const request = useMemo(() => adminRequest(owner, csrf), [owner, csrf]);
  useEffect(() => {
    let stopped = false,
      fetching = false,
      failures = 0;
    let timer: ReturnType<typeof setTimeout>;
    let nextAttempt = 0;
    async function refresh() {
      clearTimeout(timer);
      if (stopped || document.hidden || fetching) return;
      const wait = nextAttempt - Date.now();
      if (wait > 0) {
        timer = setTimeout(refresh, wait);
        return;
      }
      fetching = true;
      try {
        const snapshot = await request<Benchmarks>("/api/operator/benchmarks");
        if (stopped) return;
        if (!Array.isArray(snapshot?.runs) || !Array.isArray(snapshot.results))
          throw new Error("Incomplete benchmark response.");
        setData(snapshot);
        failures = 0;
      } catch {
        failures++;
      } finally {
        fetching = false;
        if (!stopped) {
          const delay = Math.min(120000, 15000 * 2 ** failures);
          nextAttempt = Date.now() + (failures ? delay : 1000);
          if (!document.hidden) timer = setTimeout(refresh, delay);
        }
      }
    }
    void refresh();
    window.addEventListener("focus", refresh);
    document.addEventListener("visibilitychange", refresh);
    return () => {
      stopped = true;
      clearTimeout(timer);
      window.removeEventListener("focus", refresh);
      document.removeEventListener("visibilitychange", refresh);
    };
  }, [request]);
  const params = useSearchParams();
  const [place, go] = usePlace(readPlace(params));
  const runs = new Map(data.runs.map((r) => [r.id, r]));
  const all = data.results.flatMap((r) =>
    r.pull
      ? [
          {
            ...r.pull,
            id: r.id,
            verified: confirmedBug(r),
            decision: r.decision,
            run: r.runId,
          },
        ]
      : [],
  );
  const sets = {
    all,
    verified: all.filter((r) => r.verified),
    unconfirmed: all.filter((r) => !r.verified),
  };
  const { view, q, since } = place;
  const rows = sets[view];
  const shown = rows.filter((r) =>
    matchesBenchmark(r, { ...place, search: q }, Date.now()),
  );
  const change = (to: Partial<Place>) => go({ ...place, ...to }, true);
  const toggle = (k: Key, v: string) =>
    change({
      [k]: place[k].includes(v)
        ? place[k].filter((x) => x !== v)
        : [...place[k], v],
    });
  const label = (k: Key, v: string) =>
    k === "status" ? (statuses[v] ?? v) : v;
  const chips: FilterChip[] = [
    ...(Object.keys(names) as Key[]).flatMap((k) =>
      place[k].map((v) => ({
        key: k + v,
        text: label(k, v),
        name: `Remove ${names[k].toLowerCase()} filter: ${label(k, v)}`,
        off: () => toggle(k, v),
      })),
    ),
    ...(since
      ? [
          {
            key: "since",
            text: `Opened: ${periods[since]}`,
            name: "Remove date filter",
            off: () => change({ since: "" }),
          },
        ]
      : []),
  ];
  const clear = (search = q) =>
    change({ author: [], status: [], repository: [], since: "", q: search });
  const page = params.has("run")
    ? "Run history"
    : params.has("prs") || params.has("pr") || params.has("unconfirmed")
      ? "PRs"
      : params.has("projects")
        ? "Projects"
        : params.has("runs")
          ? "Run history"
          : "Overview";
  const opened = data.results.find((r) => r.id === place.pr);
  const pull = opened?.pull;
  const choices: Record<Key, string[]> = {
    author: [...new Set(rows.map((r) => r.author))].sort(),
    status: ["open", "merged", "closed"],
    repository: [...new Set(rows.map((r) => r.repository))].sort((a, b) =>
      a.localeCompare(b),
    ),
  };
  return (
    <main
      className="admin-main admin-directory admin-benchmarks"
      data-open={(page === "PRs" && place.pr) || undefined}
    >
      <div className="admin-heading">
        <h1>Benchmarks</h1>
      </div>
      <nav className="benchmark-sections">
        {[
          ["Overview", "?"],
          ["PRs", "?prs"],
          ["Projects", "?projects"],
          ["Run history", "?runs"],
        ].map(([name, url]) => (
          <a
            key={name}
            href={url}
            aria-current={page === name ? "page" : undefined}
          >
            {name}
          </a>
        ))}
      </nav>
      {page !== "PRs" ? (
        <Panel data={data} page={page} params={params} />
      ) : (
        <div className="benchmark-split" data-open={place.pr ? "" : undefined}>
          <div className="benchmark-pulls">
            <AdminTabs
              label="Benchmarks"
              value={view}
              onChange={(next) => change({ view: next })}
              options={benchmarkViews.map(
                (name) =>
                  [
                    name,
                    <>
                      {views[name]} <AdminValue>{sets[name].length}</AdminValue>
                    </>,
                  ] as const,
              )}
            />
            <div className="admin-bar">
              <SearchField
                label="Search benchmarks"
                placeholder="Search pull requests"
                value={q}
                onValueChange={(search) => change({ q: search })}
              />
              <Menu>
                <Menu.Trigger
                  render={
                    <Button icon={<FilterIcon size={16} />}>Filter</Button>
                  }
                />
                <Menu.Content align="start" className="finding-filter-menu">
                  {(Object.keys(names) as Key[]).map((k) => (
                    <Menu.Sub
                      key={k}
                      label={names[k]}
                      value={
                        place[k].length
                          ? place[k].length > 1
                            ? `${place[k].length} chosen`
                            : label(k, place[k][0]!)
                          : "Any"
                      }
                    >
                      {choices[k].map((v) => (
                        <Menu.CheckItem
                          key={v}
                          checked={place[k].includes(v)}
                          onCheckedChange={() => toggle(k, v)}
                        >
                          <span className="arc-item-text">{label(k, v)}</span>
                        </Menu.CheckItem>
                      ))}
                    </Menu.Sub>
                  ))}
                  <Menu.Sub label="Opened" value={periods[since]}>
                    <Menu.RadioGroup
                      value={since}
                      onValueChange={(v) =>
                        change({ since: v as BenchmarkFilters["since"] })
                      }
                    >
                      {Object.entries(periods)
                        .sort(([a], [b]) => Number(a) - Number(b))
                        .map(([k, v]) => (
                          <Menu.RadioItem key={k} value={k}>
                            {v}
                          </Menu.RadioItem>
                        ))}
                    </Menu.RadioGroup>
                  </Menu.Sub>
                </Menu.Content>
              </Menu>
              <span className="benchmark-count" role="status">
                {shown.length === rows.length
                  ? `${rows.length} pull requests`
                  : `${shown.length} of ${rows.length} pull requests`}
              </span>
            </div>
            <FilterChips chips={chips} clear={() => clear()} />
            {shown.length ? (
              <div className="admin-list" role="table" aria-label="Benchmarks">
                <div className="benchmark-row admin-labels" role="row">
                  {["Pull request", "Author", "Status", "Run", "Opened"].map(
                    (h) => (
                      <span key={h} role="columnheader">
                        {h}
                      </span>
                    ),
                  )}
                </div>
                {shown.map((r) => (
                  <div
                    className="benchmark-row"
                    role="row"
                    key={r.id}
                    aria-current={r.id === place.pr ? "true" : undefined}
                  >
                    <div role="cell" className="benchmark-bug">
                      <PlaceLink
                        className="benchmark-open"
                        data-result={r.id}
                        to={{ ...place, pr: r.id, tab: "conversation" }}
                        go={go}
                      >
                        <b>{r.title}</b>
                      </PlaceLink>
                      <small>
                        <PullName repository={r.repository} number={r.number} />
                        <span className="benchmark-decision">
                          {" "}
                          · {decisionLabels[r.decision]}
                        </span>
                      </small>
                    </div>
                    <span role="cell" className="benchmark-author">
                      <Author login={r.author} />
                    </span>
                    <span role="cell" className="benchmark-status">
                      <PullStatus state={r.state ?? "unavailable"} />
                    </span>
                    <span role="cell" className="benchmark-run">
                      {r.run ? (
                        <>
                          <a href={`?run=${r.run}`}>View run</a>
                          <small>{money(runs.get(r.run)?.usdMicros)}</small>
                        </>
                      ) : (
                        "Not recorded"
                      )}
                    </span>
                    <time
                      role="cell"
                      className="benchmark-date"
                      dateTime={r.openedAt ?? undefined}
                    >
                      {day(r.openedAt)}
                    </time>
                  </div>
                ))}
              </div>
            ) : (
              <EmptyState
                icon={<SearchIcon size={20} />}
                title="No pull requests match"
                role="status"
                action={
                  <Button onClick={() => clear("")}>
                    Clear search and filters
                  </Button>
                }
              />
            )}
          </div>
          {opened && pull ? (
            <PullView
              key={opened.id}
              result={{ ...opened, pull }}
              run={opened.runId ? runs.get(opened.runId) : undefined}
              place={place}
              go={go}
              neighbors={shown.map((r) => r.id)}
              request={request}
              canRead={canRead}
            />
          ) : (
            place.pr && (
              <section className="benchmark-pull">
                <div className="benchmark-pull-bar">
                  <PlaceLink to={{ ...place, pr: null }} go={go}>
                    <ArrowLeftIcon /> Back to PRs
                  </PlaceLink>
                </div>
                <p>Record unavailable.</p>
              </section>
            )
          )}
        </div>
      )}
    </main>
  );
}
