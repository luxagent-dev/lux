import type { ReactNode } from "react";
import {
  confirmedBug,
  decisionLabels,
  benchmarkTotals,
  type BenchmarkPull,
  type Benchmarks,
} from "../src/benchmark-inputs.ts";
import { Author, PullName, placeUrl } from "./benchmark-links.tsx";
import { PullStatus } from "./pull-status.tsx";
const missing = "Not recorded";
export const day = (date?: string | null) =>
  date
    ? new Date(date).toLocaleDateString("en-US", {
        month: "short",
        day: "numeric",
        year: "numeric",
        timeZone: "UTC",
      })
    : missing;
export const money = (value?: number | null) =>
  value == null ? missing : "$" + (value / 1e6).toFixed(2);
type Fact = [string, ReactNode, string?];
function facts(name: string, items: Fact[]) {
  return (
    <section>
      <h2>{name}</h2>
      {items.map(([key, val, url]) => (
        <div className="benchmark-fact" key={key}>
          <span>{key}</span>
          {url ? <a href={url}>{val}</a> : <b>{val}</b>}
        </div>
      ))}
    </section>
  );
}
function metrics(items: [string, ReactNode, string, string?][]) {
  return (
    <dl className="overview-vitals" data-count="4">
      {items.map(([a, b, c, url]) => (
        <div key={a}>
          <dt>{a}</dt>
          <dd>{url ? <a href={url}>{b}</a> : b}</dd>
          <dd>{c}</dd>
        </div>
      ))}
    </dl>
  );
}
// A confirmed count opens the pull requests it counted, so it names the view.
const verified = (status?: string, repo?: string) =>
  placeUrl({
    view: "verified",
    status: status ? [status] : [],
    repository: repo ? [repo] : [],
  });
const merged = verified("merged");
const adoption = facts("Independent adoption", [
  ["Teams running Lux", missing],
  ["Repositories", missing],
]);
const percent = (n: number, total: number) =>
  total
    ? new Intl.NumberFormat("en-US", {
        style: "percent",
        maximumFractionDigits: 1,
      }).format(n / total)
    : missing;
function overview(data: Benchmarks) {
  const t = benchmarkTotals(data);
  const seconds = t.median === null ? null : Math.round(t.median / 1000);
  const unit = (n: number, total: number) =>
    n && t.matchedMicros !== null
      ? money(t.matchedMicros / n) + " · " + n + " of " + total + " covered"
      : missing;
  return (
    <>
      {metrics([
        [
          "Merged share",
          percent(t.merged, t.pulls),
          t.merged + " of " + t.pulls + " verified PRs",
          merged,
        ],
        [
          "Median time to merge",
          seconds === null
            ? missing
            : Math.floor(seconds / 60) + "m " + (seconds % 60) + "s",
          t.timed + " of " + t.merged + " merged PRs",
          merged,
        ],
        [
          "Projects with merged fixes",
          t.accepted + " of " + t.repositories,
          "Verified projects",
          "?projects",
        ],
        [
          "Known spend",
          money(t.usdMicros),
          t.pricedRuns + " of " + t.runs + " runs fully priced",
          "?runs",
        ],
      ])}
      <div className="benchmark-pairs">
        {facts("Investigations", [
          ["Recorded runs", t.runs, "?runs"],
          ["Manually reviewed", t.findings],
          ["Confirmed bugs", t.confirmed],
          [
            "Confirmed by merge",
            data.results.filter(
              (r) => !r.groupedUnder && r.decision === "merge",
            ).length,
          ],
          [
            "False positive rate",
            t.reviewed
              ? percent(t.falsePositives, t.reviewed) +
                " · " +
                t.falsePositives +
                " of " +
                t.reviewed
              : missing,
          ],
          [
            "False positive coverage",
            t.reviewed + " of " + t.reviewTotal + " findings",
          ],
        ])}
        {facts("Pull requests", [
          ["Opened", t.pulls, verified()],
          ["Merged", t.merged, merged],
          ["Open", t.pending, verified("open")],
          ["Closed without merging", t.closed, verified("closed")],
          [
            "Unconfirmed",
            data.results.filter((r) => r.pull && !confirmedBug(r)).length,
            "?prs&unconfirmed",
          ],
          [
            "Pending",
            data.results.filter((r) => r.decision === "pending").length,
            "?prs&unconfirmed&status=open",
          ],
          [
            "Needs review",
            data.results.filter((r) => r.decision === "needs_review").length,
            "?prs&unconfirmed&status=closed",
          ],
        ])}
        {facts("Cost per result", [
          ["Per confirmation", unit(t.covered, t.confirmed)],
          ["Per merged fix", unit(t.coveredMerged, t.merged)],
        ])}
        {adoption}
      </div>
    </>
  );
}
function directory(data: Benchmarks, history: boolean) {
  const pulls = data.results.flatMap((r) =>
    confirmedBug(r) && r.pull ? [r.pull] : [],
  );
  const projects = [
    ...new Set([...data.runs, ...pulls].map((p) => p.repository)),
  ];
  const labels = history
    ? [
        "Investigation",
        "Repository",
        "Started",
        "Model",
        "Reasoning effort",
        "Run cost",
      ]
    : ["Repository", "PRs", "Language", "Last run", "Merged fixes"];
  const rows: ReactNode[][] = history
    ? data.runs.map((run) => [
        <a key={run.id} href={"?run=" + run.id}>
          {run.id.slice(0, 8)}
        </a>,
        <PullName key={run.id} repository={run.repository} />,
        day(run.startedAt),
        run.model ?? missing,
        run.effort ?? missing,
        money(run.usdMicros),
      ])
    : projects.map((repo) => {
        const group = pulls.filter((p) => p.repository === repo);
        const runs = data.runs.filter((r) => r.repository === repo);
        const last = runs
          .flatMap((r) => r.startedAt ?? [])
          .sort()
          .at(-1);
        return [
          <PullName key={repo} repository={repo} />,
          <a key={repo} href={verified(undefined, repo)}>
            {group.length}
          </a>,
          runs.find((r) => r.language)?.language ?? missing,
          day(last),
          <a key={repo} href={verified("merged", repo)}>
            {group.filter((x) => x.state === "merged").length}
          </a>,
        ];
      });
  return (
    <>
      {rows.length ? (
        <div className="admin-list">
          {[labels, ...rows].map((r, i) => (
            <div
              className={`benchmark-project${history ? " benchmark-history" : ""}${i ? "" : " admin-labels"}`}
              key={i}
            >
              {r.map((v, j) => (
                <span key={j} data-name={labels[j]}>
                  {v}
                </span>
              ))}
            </div>
          ))}
        </div>
      ) : (
        <p>{history ? "No marked runs." : "No projects yet."}</p>
      )}
      <div className="benchmark-pairs benchmark-lower">
        {history
          ? facts("Known spend", [
              ["Including rechecks", money(benchmarkTotals(data).usdMicros)],
            ])
          : adoption}
      </div>
    </>
  );
}
export const runFacts = (
  run?: Benchmarks["runs"][number],
  more: Fact[] = [],
  link = true,
) =>
  facts("Investigation", [
    [
      "Run",
      run?.id.slice(0, 8) ?? missing,
      link && run ? "?run=" + run.id : undefined,
    ],
    ...more,
    ["Started", day(run?.startedAt)],
    ["Model", run?.model ?? missing],
    ["Reasoning effort", run?.effort ?? missing],
    ["Run cost", money(run?.usdMicros)],
    ["Rechecks", money(run?.checkUsdMicros)],
  ]);
export const fixFacts = (pull: BenchmarkPull) =>
  facts("Fix authoring", [
    ["PR author", <Author key="author" login={pull.author} />],
    ["Model", pull.fixModel ?? missing],
    ["Reasoning effort", pull.fixEffort ?? missing],
  ]);

export function Panel({
  page,
  params,
  data,
}: {
  page: string;
  params: Pick<URLSearchParams, "has" | "get">;
  data: Benchmarks;
}) {
  if (page === "Overview") return overview(data);
  if (!params.has("run")) return directory(data, page === "Run history");
  const run = data.runs.find((r) => r.id === params.get("run"));
  if (!run) return <p>Record unavailable.</p>;
  const group = data.results.filter((r) => r.runId === run.id);
  const findings = group.filter((r) => !r.groupedUnder);
  // The run in Lux lists these findings. Only its members can open it.
  const inLux = run.canOpen ? "/#run/" + run.id : undefined;
  return (
    <>
      <h2>
        <PullName repository={run.repository} />
      </h2>
      <div className="benchmark-pairs benchmark-lower">
        {runFacts(run, inLux ? [["Report", "Open run", inLux]] : [], false)}
        {facts("Findings", [
          ["Confirmed", findings.filter(confirmedBug).length, inLux],
          [
            "False positives",
            findings.filter((r) => r.result === "false_positive").length,
            inLux,
          ],
          [
            "Unchecked",
            findings.filter((r) => !confirmedBug(r) && r.result === "unchecked")
              .length,
            inLux,
          ],
        ])}
      </div>
      {group.some((r) => r.pull) && <h2>Pull requests</h2>}
      {group.map(
        ({ pull, id, decision }) =>
          pull && (
            <div className="benchmark-fact" key={id}>
              <div>
                <a href={placeUrl({ pr: id })}>{pull.title}</a>
                <small>
                  <PullName repository={pull.repository} number={pull.number} />{" "}
                  · <Author login={pull.author} /> · {decisionLabels[decision]}
                </small>
              </div>
              <PullStatus state={pull.state ?? "unavailable"} />
            </div>
          ),
      )}
    </>
  );
}
