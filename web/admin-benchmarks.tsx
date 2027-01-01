"use client";
import { BenchmarkLink, Panel, day, money } from "./benchmark-panel.tsx";
import { useSearchParams } from "next/navigation";
import {
  matchesBenchmark,
  benchmarkPeriods as periods,
  type Benchmarks,
  type BenchmarkFilters,
} from "../src/benchmark-inputs.ts";
import { useState } from "react";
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
export default function AdminBenchmarks({ data }: { data: Benchmarks }) {
  const params = useSearchParams();
  const runs = new Map(data.runs.map((r) => [r.id, r]));
  const all = data.results.flatMap((r) =>
    r.pull
      ? [
          {
            ...r.pull,
            id: r.id,
            verified: r.result === "confirmed",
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
          <BenchmarkLink
            key={name}
            href={url}
            aria-current={page === name ? "page" : undefined}
          >
            {name}
          </BenchmarkLink>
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
                    <BenchmarkLink
                      href={view === "verified" ? "?pr=" + r.id : r.url}
                    >
                      <b>{r.title}</b>
                    </BenchmarkLink>
                    <small>
                      <BenchmarkLink href={r.url}>
                        {r.repository} #{r.number}
                      </BenchmarkLink>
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
                        <BenchmarkLink href={`?run=${r.run}`}>
                          View run
                        </BenchmarkLink>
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
