import type { ReactNode } from "react";
import { useEffect, useState } from "react";
import { Button } from "@cloudflare/kumo/components/button";
import type { BugSuggestion } from "../src/autonomous-findings.ts";
import type { RequestFn, RunSummary } from "./model.ts";

export type BugFeedResult = {
  items: Pick<BugSuggestion, "id" | "title" | "impact" | "suggestedFix">[];
  total: number;
  pageSize: number;
};

export function BugFeed({
  request,
  search,
  projectId,
  revision,
  runs,
  empty,
  initialFeed,
}: {
  request: RequestFn;
  search: string;
  projectId: string;
  revision?: string;
  runs: RunSummary[];
  empty?: ReactNode;
  initialFeed?: BugFeedResult;
}) {
  const [feed, setFeed] = useState<BugFeedResult | undefined>(initialFeed);
  const [page, setPage] = useState(1);
  const [retry, setRetry] = useState(0);
  const [error, setError] = useState("");
  useEffect(() => {
    let current = true;
    const timer = window.setTimeout(() => {
      void request<BugFeedResult>("/api/findings/search", "POST", {
        actionableOnly: true,
        search,
        projectId: projectId || undefined,
        page,
        pageSize: 20,
      })
        .then((value) => {
          if (!current) return;
          setFeed(value);
          setError("");
        })
        .catch((cause) => {
          if (current)
            setError(
              cause instanceof Error
                ? cause.message
                : "Could not load suggested fixes.",
            );
        });
    }, 200);
    return () => {
      current = false;
      window.clearTimeout(timer);
    };
  }, [request, search, projectId, revision, page, retry]);
  const active = runs.filter(
    (run) => !["completed", "stopped", "failed"].includes(run.state),
  );
  return (
    <section className="bug-feed" aria-label="Suggested fixes">
      {active.length && !!feed?.items.length ? (
        <div className="bug-feed-progress">
          {active.map((run) => (
            <a key={run.id} href={`#run/${run.id}`}>
              {run.agentName}: {run.state}
            </a>
          ))}
        </div>
      ) : null}
      {error ? (
        <div role="alert">
          <p>{error}</p>
          <Button
            variant="secondary"
            onClick={() => setRetry((value) => value + 1)}
          >
            Retry
          </Button>
        </div>
      ) : null}
      {!feed && !error ? <p role="status">Loading fixes…</p> : null}
      {feed && !feed.items.length ? (
        search || projectId ? (
          <p className="bug-feed-empty">No fixes match these filters.</p>
        ) : (
          empty || <p className="bug-feed-empty">No suggested fixes yet.</p>
        )
      ) : null}
      {feed?.items.map((finding) => (
        <article className="bug-feed-item" key={finding.id}>
          <h2>
            <a href={`#finding/${finding.id}`}>{finding.title}</a>
          </h2>
          <p>{finding.impact}</p>
          <div className="bug-feed-fix">
            <h3>Suggested fix</h3>
            <p>{finding.suggestedFix}</p>
          </div>
          <a className="bug-feed-evidence" href={`#finding/${finding.id}`}>
            View evidence
          </a>
        </article>
      ))}
      {feed && feed.total > feed.pageSize ? (
        <nav aria-label="Fix feed pages" className="bug-feed-pages">
          <Button
            variant="secondary"
            disabled={page === 1}
            onClick={() => setPage((value) => value - 1)}
          >
            Previous
          </Button>
          <Button
            variant="secondary"
            disabled={page * feed.pageSize >= feed.total}
            onClick={() => setPage((value) => value + 1)}
          >
            Next
          </Button>
        </nav>
      ) : null}
    </section>
  );
}
