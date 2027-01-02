import { SeverityMark } from "./severity-mark.tsx";
import { findingHref } from "./finding-address.ts";
import { useEffect, useState } from "react";
import { Button, LinkButton } from "@cloudflare/kumo/components/button";
import { Link } from "@cloudflare/kumo/components/link";
import { regressionOutcome } from "../src/regression-result.ts";
import {
  date,
  terminalRun,
  type RunResults,
  type FindingSummary,
  type RequestFn,
  type RunSummary,
} from "./model.ts";
import { reviewPath } from "../src/review-route.ts";
import { useHistoryRequest } from "./history.tsx";
import {
  agentLatestKey,
  keptPagesOf,
  latestResultRun,
  runResultsPath,
} from "./early-reads.ts";

type Result =
  | { phase: "loading" }
  | { phase: "empty" }
  | { phase: "error"; message: string }
  | { phase: "ready"; detail: RunResults };

export function AgentLatestResult({
  onResult,
  showAll,
  canRun,
  agentId,
  revision,
  request,
  latestRunId,
  findings,
  runs,
}: {
  onResult: (run: RunResults["run"] | undefined) => void;
  showAll?: () => void;
  canRun: boolean;
  agentId: string;
  revision?: string;
  request: RequestFn;
  latestRunId?: string | null;
  findings: FindingSummary[];
  runs: RunSummary[];
}) {
  // What was read before, or ahead of this visit, shows while it is read
  // again.
  const [result, setResult] = useState<Result>(() => {
    const detail = keptPagesOf(request).get<RunResults>(
      agentLatestKey(agentId),
    );
    return detail ? { phase: "ready", detail } : { phase: "loading" };
  });
  const [attempt, setAttempt] = useState(0);
  const requestPage = useHistoryRequest(request, revision);
  useEffect(() => {
    let current = true;
    // The agent is keyed by id. Keep its result in place while a workspace
    // refresh reads the same run, including when history supplies the id.
    setResult((previous) =>
      previous.phase === "ready" &&
      (latestRunId === undefined || previous.detail.run.id === latestRunId)
        ? previous
        : { phase: "loading" },
    );
    const load = async () => {
      const items =
        latestRunId === undefined
          ? (
              await requestPage<RunSummary>({
                kind: "run",
                agentId,
                pageSize: 25,
              })
            ).items
          : undefined;
      const id = items ? latestResultRun(items) : latestRunId;
      if (!current) return;
      if (!id) {
        setResult({ phase: "empty" });
        return;
      }
      const keep = keptPagesOf(request).reading();
      const detail = await request<RunResults>(runResultsPath(id));
      if (!current) return;
      keep(agentLatestKey(agentId), detail);
      setResult({ phase: "ready", detail });
    };
    void load().catch((cause: unknown) => {
      if (current)
        setResult({
          phase: "error",
          message:
            cause instanceof Error
              ? cause.message
              : "Cannot load the latest result.",
        });
    });
    return () => {
      current = false;
    };
  }, [agentId, latestRunId, requestPage, request, attempt]);
  useEffect(() => {
    onResult(result.phase === "ready" ? result.detail.run : undefined);
  }, [result, onResult]);
  if (!canRun && result.phase === "empty" && showAll) return null;
  const detail = result.phase === "ready" ? result.detail : undefined;
  const regression =
    detail &&
    (detail.run.snapshot.agent.regression ||
      detail.run.snapshot.agent.nativeRegression)
      ? regressionOutcome(detail.run)
      : undefined;
  // Bugs the latest test run found or saw again, minus any marked fixed.
  const bugs = detail
    ? detail.findings
        .filter((finding) =>
          ["confirmed", "suspected", "duplicate"].includes(finding.status),
        )
        .map((finding) =>
          openBug(finding, detail.run.createdAt, findings, runs),
        )
        .filter((bug) => bug !== undefined)
    : [];
  return (
    <section
      data-summary={!!showAll || undefined}
      className="agent-open-bugs"
      aria-label="Open bugs"
    >
      <div className="agent-section-heading">
        <h2>{regression ? "Latest result" : "Latest findings"}</h2>
        <div className="actions">
          {showAll && bugs.length ? (
            <Button variant="ghost" onClick={showAll}>
              View all
            </Button>
          ) : null}
          {detail ? (
            <LinkButton variant="secondary" href={`#run/${detail.run.id}`}>
              View result
            </LinkButton>
          ) : null}
        </div>
      </div>
      {result.phase === "loading" ? (
        <p role="status">Loading latest result…</p>
      ) : null}
      {result.phase === "empty" ? (
        <p>
          {canRun ? "Run this agent to check for bugs." : "No findings yet."}
        </p>
      ) : null}
      {result.phase === "error" ? (
        <div role="alert">
          <p>{result.message}</p>
          <Button
            variant="secondary"
            aria-label="Retry latest result"
            onClick={() => setAttempt((value) => value + 1)}
          >
            Retry
          </Button>
        </div>
      ) : null}
      {detail ? (
        <p className="agent-open-bugs-checked">
          {regression
            ? `Regression ${regression} on ${date(detail.run.createdAt)}`
            : !terminalRun(detail.run.state)
              ? `Started ${date(detail.run.createdAt)}`
              : detail.run.state === "completed"
                ? `Last checked ${date(detail.run.createdAt)}`
                : `The last run did not finish${
                    detail.run.stopReason ? `: ${detail.run.stopReason}` : "."
                  }`}
        </p>
      ) : null}
      {detail &&
      !regression &&
      bugs.length === 0 &&
      detail.run.state === "completed" ? (
        <p className="agent-open-bugs-empty">No open bugs.</p>
      ) : null}
      {(showAll ? bugs.slice(0, 4) : bugs).map((bug) =>
        showAll ? (
          <div className="agent-finding-row" key={bug.id}>
            <Link href={findingHref(bug.id)}>{bug.title}</Link>
            <SeverityMark level={bug.severity} />
          </div>
        ) : (
          <article className="agent-bug-card" key={bug.id}>
            <div>
              <p className="agent-result-title">
                <Link href={findingHref(bug.id)}>{bug.title}</Link>
              </p>
              {bug.impact ? (
                <p className="agent-result-impact">{bug.impact}</p>
              ) : null}
            </div>
            <div className="agent-bug-footer">
              <dl className="agent-bug-facts">
                {bug.firstFound ? (
                  <div>
                    <dt>First found</dt>
                    <dd>{date(bug.firstFound)}</dd>
                  </div>
                ) : null}
                <div>
                  <dt>Last seen</dt>
                  <dd>{date(bug.lastSeen)}</dd>
                </div>
                {bug.fix ? (
                  <div>
                    <dt>Fix</dt>
                    <dd>{bug.fix.label}</dd>
                  </div>
                ) : null}
              </dl>
              {bug.fix?.review ? (
                <LinkButton variant="secondary" href={bug.fix.review}>
                  Review fix
                </LinkButton>
              ) : null}
            </div>
          </article>
        ),
      )}
    </section>
  );
}

// One open bug from the latest run. A repeat reports the original bug.
function openBug(
  finding: RunResults["findings"][number],
  seenAt: string,
  findings: FindingSummary[],
  runs: RunSummary[],
) {
  const id = finding.duplicateOf ?? finding.id;
  const original =
    findings.find((item) => item.id === id) ??
    (finding.duplicateOf ? undefined : finding);
  if (original?.resolution === "fixed") return undefined;
  const repair = runs
    .filter((run) => run.repairFindingId === id)
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0];
  const pull = repair?.repairResult;
  const repository = pull?.url.match(
    /github\.com\/([^/]+\/[^/]+)\/pull\//,
  )?.[1];
  return {
    id,
    severity: finding.severity,
    title: original?.title ?? finding.title,
    impact: finding.impact || finding.actual,
    firstFound: original?.createdAt,
    lastSeen: seenAt,
    fix: pull
      ? {
          label:
            pull.state === "draft"
              ? `Draft PR #${pull.number}`
              : `PR #${pull.number}, waiting for review`,
          review: repository
            ? reviewPath(repository, String(pull.number))
            : undefined,
        }
      : repair && !terminalRun(repair.state)
        ? { label: "Drafting a fix" }
        : undefined,
  };
}
