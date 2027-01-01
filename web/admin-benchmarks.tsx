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
import { useEffect, useState } from "react";
import { Button } from "./arc/button.tsx";
import { EmptyState } from "./arc/empty-state.tsx";
import { SearchField } from "./arc/field.tsx";
import { Menu } from "./arc/menu.tsx";
import { FilterChips, type FilterChip } from "./filter-chips.tsx";
import { FilterIcon, SearchIcon } from "./icons.tsx";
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
export default function AdminBenchmarks({
  data: initial,
  owner,
  csrf,
}: {
  data: Benchmarks;
  owner: string;
  csrf: string;
}) {
  const [data, setData] = useState(initial);
  useEffect(() => {
    const request = adminRequest(owner, csrf);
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
  }, [owner, csrf]);
  const params = useSearchParams();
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
  const verified = all.filter((r) => r.verified);
  const unconfirmed = all.filter((r) => !r.verified);
  const [q, setQ] = useState(params.get("q") ?? "");
  const [on, setOn] = useState<Record<Key, string[]>>({
    author: params.getAll("author"),
    status: params.getAll("status"),
    repository: params.getAll("repo"),
  });
  const [since, setSince] = useState<BenchmarkFilters["since"]>("");
  const [view, setView] = useState<"verified" | "unconfirmed">(
    params.has("unconfirmed") ? "unconfirmed" : "verified",
  );
  const rows = view === "verified" ? verified : unconfirmed;
  const shown = rows.filter((r) =>
    matchesBenchmark(r, { ...on, search: q, since }, Date.now()),
  );
  const toggle = (k: Key, v: string) =>
    setOn((s) => ({
      ...s,
      [k]: s[k].includes(v) ? s[k].filter((x) => x !== v) : [...s[k], v],
    }));
  const label = (k: Key, v: string) => (k === "status" ? statuses[v]! : v);
  const chips: FilterChip[] = [
    ...(Object.keys(on) as Key[]).flatMap((k) =>
      on[k].map((v) => ({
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
            off: () => setSince(""),
          },
        ]
      : []),
  ];
  const clear = () => {
    setOn({ author: [], status: [], repository: [] });
    setSince("");
  };
  const page = params.has("run")
    ? "Run history"
    : params.has("pr")
      ? "PRs"
      : params.has("projects")
        ? "Projects"
        : params.has("runs")
          ? "Run history"
          : params.has("prs") || params.has("unconfirmed")
            ? "PRs"
            : "Overview";
  const detail = params.has("pr") || params.has("run");
  const choices: Record<Key, string[]> = {
    author: [...new Set(rows.map((r) => r.author))].sort(),
    status: ["open", "merged", "closed"],
    repository: [...new Set(rows.map((r) => r.repository))].sort((a, b) =>
      a.localeCompare(b),
    ),
  };
  return (
    <main className="admin-main admin-directory admin-benchmarks">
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
      {page !== "PRs" || detail ? (
        <Panel data={data} page={page} params={params} />
      ) : (
        <>
          <AdminTabs
            label="Benchmarks"
            value={view}
            onChange={setView}
            options={
              [
                [
                  "verified",
                  <>
                    Verified <AdminValue>{verified.length}</AdminValue>
                  </>,
                ],
                [
                  "unconfirmed",
                  <>
                    Unconfirmed <AdminValue>{unconfirmed.length}</AdminValue>
                  </>,
                ],
              ] as const
            }
          />
          <div className="admin-bar">
            <SearchField
              label="Search benchmarks"
              placeholder="Search pull requests"
              value={q}
              onValueChange={setQ}
            />
            <Menu>
              <Menu.Trigger
                render={<Button icon={<FilterIcon size={16} />}>Filter</Button>}
              />
              <Menu.Content align="start" className="finding-filter-menu">
                {(Object.keys(names) as Key[]).map((k) => (
                  <Menu.Sub
                    key={k}
                    label={names[k]}
                    value={
                      on[k].length
                        ? on[k].length > 1
                          ? `${on[k].length} chosen`
                          : label(k, on[k][0]!)
                        : "Any"
                    }
                  >
                    {choices[k].map((v) => (
                      <Menu.CheckItem
                        key={v}
                        checked={on[k].includes(v)}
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
                      setSince(v as BenchmarkFilters["since"])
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
          <FilterChips chips={chips} clear={clear} />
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
                <div className="benchmark-row" role="row" key={r.url}>
                  <div role="cell" className="benchmark-bug">
                    <a href={view === "verified" ? "?pr=" + r.id : r.url}>
                      <b>{r.title}</b>
                    </a>
                    <small>
                      <a href={r.url}>
                        {r.repository} #{r.number}
                      </a>{" "}
                      · {decisionLabels[r.decision]}
                    </small>
                  </div>
                  <span role="cell" className="benchmark-author">
                    {r.author}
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
                <Button
                  onClick={() => {
                    clear();
                    setQ("");
                  }}
                >
                  Clear search and filters
                </Button>
              }
            />
          )}
        </>
      )}
    </main>
  );
}
