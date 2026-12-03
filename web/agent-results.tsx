import { useEffect, useState } from "react";
import { Button, LinkButton } from "@cloudflare/kumo/components/button";
import { Link } from "@cloudflare/kumo/components/link";
import { regressionOutcome } from "../src/regression-result.ts";
import {
  date,
  terminalRun,
  testsSite,
  type Detail,
  type RequestFn,
  type RunSummary,
} from "./model.ts";
import { StatusBadge } from "./ui.tsx";
import { useHistoryRequest } from "./history.tsx";

type Result =
  | { phase: "loading" }
  | { phase: "empty" }
  | { phase: "error"; message: string }
  | { phase: "ready"; detail: Detail };

export function AgentLatestResult({
  agentId,
  revision,
  request,
  latestRunId,
}: {
  agentId: string;
  revision?: string;
  request: RequestFn;
  latestRunId?: string | null;
}) {
  const [result, setResult] = useState<Result>({ phase: "loading" });
  const [attempt, setAttempt] = useState(0);
  const requestPage = useHistoryRequest(request, revision);
  useEffect(() => {
    let current = true;
    // A new identity/retry loads; only this attempt may publish a response.
    setResult({ phase: "loading" });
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
      const id = items ? (items.find(testsSite) ?? items[0])?.id : latestRunId;
      if (!current) return;
      if (!id) {
        setResult({ phase: "empty" });
        return;
      }
      const detail = await request<Detail>(`/api/runs/${id}`);
      if (current) setResult({ phase: "ready", detail });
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
  const detail = result.phase === "ready" ? result.detail : undefined;
  const confirmed =
    detail?.findings.filter((finding) => finding.status === "confirmed") || [];
  // Bugs seen again still happen on the site, so they count as found.
  const repeats =
    detail?.findings.filter((finding) => finding.status === "duplicate") || [];
  const finding = confirmed[0] ?? repeats[0];
  const found = confirmed.length + repeats.length;
  const regression =
    detail &&
    (detail.run.snapshot.agent.regression ||
      detail.run.snapshot.agent.nativeRegression)
      ? regressionOutcome(detail.run)
      : undefined;
  const count = confirmed.length;
  return (
    <section className="agent-latest-result" aria-label="Latest result">
      <div className="agent-section-heading">
        <h2>Latest result</h2>
        {detail ? <StatusBadge value={regression || detail.run.state} /> : null}
      </div>
      {result.phase === "loading" ? (
        <p role="status">Loading latest result…</p>
      ) : null}
      {result.phase === "empty" ? <p>No runs yet.</p> : null}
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
        <>
          <h3 className="agent-result-count">
            {regression
              ? `Regression ${regression}`
              : repeats.length
                ? `${found} ${found === 1 ? "bug" : "bugs"} found`
                : count
                  ? `${count} confirmed ${count === 1 ? "bug" : "bugs"}`
                  : detail.run.state === "completed"
                    ? "No confirmed bugs"
                    : terminalRun(detail.run.state)
                      ? "Run did not finish"
                      : "Run in progress"}
          </h3>
          {finding ? (
            <>
              <p className="agent-result-title">
                <Link href={`#finding/${finding.id}`}>{finding.title}</Link>
              </p>
              <p className="agent-result-impact">
                {finding.impact || finding.actual}
              </p>
            </>
          ) : null}
          {detail.run.stopReason && !repeats.length ? (
            <p className="agent-result-impact">{detail.run.stopReason}</p>
          ) : null}
          <div className="agent-result-footer">
            <span>{date(detail.run.createdAt)}</span>
            <LinkButton
              variant="secondary"
              className="primary-action"
              href={`#run/${detail.run.id}`}
            >
              View result
            </LinkButton>
          </div>
        </>
      ) : null}
    </section>
  );
}
