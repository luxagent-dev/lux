import type { ReactNode } from "react";
import {
  confirmedBug,
  decisionLabels,
  benchmarkTotals,
  type Benchmarks,
} from "../src/benchmark-inputs.ts";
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
const list = "?prs",
  merged = "?prs&status=merged";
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
          ["Opened", t.pulls, list],
          ["Merged", t.merged, merged],
          ["Open", t.pending, "?prs&status=open"],
          ["Closed without merging", t.closed, "?prs&status=closed"],
          [
            "Unconfirmed",
            data.results.filter(
              (r) => r.pull && !confirmedBug(r) && r.result === "unchecked",
            ).length,
            "?unconfirmed",
          ],
          [
            "Pending",
            data.results.filter((r) => r.decision === "pending").length,
            "?unconfirmed&status=open",
          ],
          [
            "Needs review",
            data.results.filter((r) => r.decision === "needs_review").length,
            "?unconfirmed&status=closed",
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
    ? ["Investigation", "Model", "Reasoning effort", "Run cost"]
    : ["Repository", "Language", "Last run", "Merged fixes"];
  const rows: ReactNode[][] = history
    ? data.runs.map((run) => [
        <a key={run.id} href={"?run=" + run.id}>
          {run.repository}
          <small>
            {day(run.startedAt)} · {run.id.slice(0, 8)}
          </small>
        </a>,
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
          <a key={repo} href={"?prs&repo=" + repo}>
            {repo}
            <small>
              {group.length} {group.length === 1 ? "PR" : "PRs"}
            </small>
          </a>,
          runs.find((r) => r.language)?.language ?? missing,
          day(last),
          <a key={repo} href={merged + "&repo=" + repo}>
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
              className={"benchmark-project " + (!i ? "admin-labels" : "")}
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
  if (!params.has("run") && !params.has("pr"))
    return directory(data, page === "Run history");
  const item = data.results.find((r) => r.id === params.get("pr"));
  const run = data.runs.find(
    (r) => r.id === (item?.runId ?? params.get("run")),
  );
  if (!run && !item) return <p>Record unavailable.</p>;
  const group = data.results.filter((r) =>
    item ? r === item : r.runId === run?.id,
  );
  const findings = group.filter((r) => !r.groupedUnder);
  const pull = item?.pull;
  return (
    <>
      <h2>{pull?.title ?? run?.repository}</h2>
      <div className="benchmark-pairs benchmark-lower">
        {facts("Investigation", [
          [
            "Run",
            run?.id.slice(0, 8) ?? missing,
            run && item
              ? "?run=" + run.id
              : run?.canOpen
                ? "/#run/" + run.id
                : undefined,
          ],
          ["Started", day(run?.startedAt)],
          ["Model", run?.model ?? missing],
          ["Reasoning effort", run?.effort ?? missing],
          ["Run cost", money(run?.usdMicros)],
          ["Rechecks", money(run?.checkUsdMicros)],
        ])}
        {pull
          ? facts("Fix authoring", [
              ["PR author", pull.author],
              ["Model", pull.fixModel ?? missing],
              ["Reasoning effort", pull.fixEffort ?? missing],
            ])
          : facts("Findings", [
              ["Confirmed", findings.filter(confirmedBug).length],
              [
                "False positives",
                findings.filter((r) => r.result === "false_positive").length,
              ],
              [
                "Unchecked",
                findings.filter(
                  (r) => !confirmedBug(r) && r.result === "unchecked",
                ).length,
              ],
            ])}
      </div>
      {group.some((r) => r.pull) && <h2>Pull requests</h2>}
      {group.map(
        ({ pull: x, id, decision }) =>
          x && (
            <div className="benchmark-fact" key={id}>
              <div>
                <a href={"?pr=" + id}>{x.title}</a>
                <small>
                  <a href={x.url}>
                    {x.repository} #{x.number}
                  </a>{" "}
                  · {x.author} · {decisionLabels[decision]}
                </small>
              </div>
              <PullStatus state={x.state ?? "unavailable"} />
            </div>
          ),
      )}
    </>
  );
}
