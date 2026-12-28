"use client";

import { useEffect, useState } from "react";
import type { Report } from "../../results-data.ts";
import { PublicLink } from "../action-link.tsx";
import { SeverityMark } from "../../../web/severity-mark.tsx";
import { levelOf } from "../severity-level.ts";
import { Menu, MenuChoices } from "../console-menu.tsx";
import { Icon } from "../icons.tsx";
import { LINK } from "../reading/prose.tsx";
import { Segmented } from "../segmented.tsx";

const FILTERS = {
  all: "All",
  Real: "Real",
  Arguable: "Arguable",
  detail: "Wrong detail",
} as const;
type Filter = keyof typeof FILTERS;

const EVERY = "All apps";
/** How many reports show before "Show all". */
const FIRST = 10;

const control =
  "flex h-11 cursor-pointer items-center justify-center gap-2 rounded-[0.625rem] border border-line-strong bg-[#111] px-4 font-ui text-[max(0.9375rem,13px)] font-medium text-ink transition-colors hover:bg-[#262626]";

// Shows the text between backticks as code.
const withCode = (text: string) =>
  text.split("`").map((part, index) =>
    index % 2 ? (
      <code key={index} className="font-mono text-[0.95em]">
        {part}
      </code>
    ) : (
      part
    ),
  );

/** Every report, by title. One opens to what its replay showed. */
export function ReportList({ reports }: { reports: Report[] }) {
  const [filter, setFilter] = useState<Filter>("all");
  const [app, setApp] = useState(EVERY);
  const [whole, setWhole] = useState(false);
  const [target, setTarget] = useState("");

  useEffect(() => {
    function followReport() {
      const anchor = location.hash.slice(1);
      if (!reports.some((report) => report.anchor === anchor)) return;
      setFilter("all");
      setApp(EVERY);
      setWhole(true);
      setTarget(anchor);
    }
    followReport();
    window.addEventListener("hashchange", followReport);
    return () => window.removeEventListener("hashchange", followReport);
  }, [reports]);

  useEffect(() => {
    if (!target) return;
    const frame = requestAnimationFrame(() => {
      if (location.hash === `#${target}`)
        document.getElementById(target)?.scrollIntoView();
      setTarget("");
    });
    return () => cancelAnimationFrame(frame);
  }, [target]);

  const passes = (report: Report) =>
    filter === "all" ||
    (filter === "detail" ? report.wrongDetail : report.result === filter);
  const matching = reports.filter(passes);
  const found = matching.filter(
    (report) => app === EVERY || report.app === app,
  );
  const shown = new Set(whole ? found : found.slice(0, FIRST));
  const apps = [...new Set(reports.map((report) => report.app))].sort();

  return (
    <div className="mt-6">
      <div className="flex flex-wrap items-center gap-3">
        <Segmented
          label="Result"
          value={filter}
          options={Object.entries(FILTERS) as [Filter, string][]}
          onChange={setFilter}
          className="max-sm:w-full max-sm:[&>button]:px-1"
        />
        <Menu
          label="App"
          align="start"
          trigger={
            <button type="button" className={`${control} max-sm:w-full`}>
              {app}
              <Icon name="open" className="size-4 text-[#949494]" />
            </button>
          }
        >
          <MenuChoices
            value={app}
            choices={[EVERY, ...apps].map((name) => ({
              value: name,
              name,
              count: matching.filter(
                (report) => name === EVERY || report.app === name,
              ).length,
            }))}
            onChange={setApp}
          />
        </Menu>
        <p
          role="status"
          className="text-[max(0.9375rem,13px)] tabular-nums text-[#a4a4a2] sm:ml-auto"
        >
          {found.length} {found.length === 1 ? "report" : "reports"}
        </p>
      </div>
      <noscript>
        <style>{".landing #reports > li { display: block }"}</style>
      </noscript>
      {found.length ? (
        <ul
          id="reports"
          className="mt-4 overflow-hidden rounded-[1.25rem] border border-line-strong bg-card"
        >
          {reports.map((report) => (
            <li
              id={report.anchor}
              key={report.title}
              className={`scroll-mt-28 border-t border-line first:border-t-0 ${shown.has(report) ? "" : "hidden"}`}
            >
              <Row report={report} />
            </li>
          ))}
        </ul>
      ) : (
        <p className="mt-4 rounded-[1.25rem] border border-line-strong bg-card p-6 text-[1.0625rem] leading-7 text-[#c4c4c2] sm:p-8">
          No reports about {app} match this filter.
        </p>
      )}
      {found.length > shown.size && (
        <button
          type="button"
          onClick={() => setWhole(true)}
          className={`${control} mt-4 max-sm:w-full`}
        >
          Show all {found.length}
        </button>
      )}
    </div>
  );
}

function Row({ report }: { report: Report }) {
  const { title, app, severity, result, saw, why, wrongDetail, replay } =
    report;
  return (
    <details className="group">
      <summary className="grid cursor-pointer list-none grid-cols-[minmax(0,1fr)_1.25rem] items-start gap-x-4 px-5 py-4 transition-colors duration-100 hover:bg-white/[0.045] focus-visible:-outline-offset-2 sm:px-8 [&::-webkit-details-marker]:hidden">
        <span className="text-[1.0625rem] font-medium leading-6 text-ink [overflow-wrap:anywhere]">
          {withCode(title)}
        </span>
        <Icon
          name="chevron"
          className="mt-0.5 size-[1.25rem] text-[#949494] transition-transform duration-200 group-open:rotate-90"
        />
        <span className="mt-1 flex flex-wrap items-center gap-x-4 gap-y-1 text-[max(0.9375rem,13px)] leading-5 text-[#949494]">
          <span className={result === "Real" ? "text-[#c4c4c2]" : ""}>
            {result}
          </span>
          <SeverityMark level={levelOf(severity)} />
          <span>{app}</span>
          {wrongDetail && <span>Wrong detail</span>}
        </span>
      </summary>
      <dl className="grid gap-x-10 gap-y-5 border-t border-line px-5 py-6 text-[1.0625rem] leading-7 text-[#c4c4c2] [overflow-wrap:anywhere] sm:px-8 lg:grid-cols-2">
        <Fact name="What the replay showed">{withCode(saw)}</Fact>
        <Fact name={`Why it is ${result.toLowerCase()}`}>{withCode(why)}</Fact>
        {wrongDetail && (
          <Fact name="Wrong detail">{withCode(wrongDetail)}</Fact>
        )}
        {replay && (
          <Fact name="Replay">
            <PublicLink href={replay} className={LINK}>
              Watch it happen
            </PublicLink>
          </Fact>
        )}
      </dl>
    </details>
  );
}

const Fact = ({
  name,
  children,
}: {
  name: string;
  children: React.ReactNode;
}) => (
  <div>
    <dt className="font-[650] text-ink">{name}</dt>
    <dd>{children}</dd>
  </div>
);
