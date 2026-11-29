import { FindingReports, type BugFeedItem } from "./finding-reports.tsx";
import { failureSurface } from "../src/finding-reading.ts";
import type { ReactNode } from "react";
import { useEffect, useRef, useState } from "react";
import { Button } from "@cloudflare/kumo/components/button";
import { Input } from "@cloudflare/kumo/components/input";
import { Select } from "@cloudflare/kumo/components/select";
import type { RequestFn, RunSummary } from "./model.ts";

export type BugFeedResult = {
  items: BugFeedItem[];
  total: number;
  pageSize: number;
  projects?: { id: string; name: string; origin: string }[];
};
export function BugFeed({
  request,
  search,
  projectId,
  revision,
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
  const [query, setQuery] = useState(search);
  const [site, setSite] = useState(projectId);
  const [showSearch, setShowSearch] = useState(false);
  const searchInput = useRef<HTMLInputElement>(null);
  const searchVisible = showSearch || query !== "";
  const [status, setStatus] = useState<"needs_review" | "reviewed">(
    "needs_review",
  );
  useEffect(() => {
    let current = true;
    const timer = window.setTimeout(() => {
      void request<BugFeedResult>("/api/findings/search", "POST", {
        actionableOnly: true,
        search: query,
        projectId: site || undefined,
        feedStatus: status,
        page,
        pageSize: 20,
      })
        .then((value) => {
          if (current) {
            setFeed(value);
            setError("");
          }
        })
        .catch((cause) => {
          if (current)
            setError(
              cause instanceof Error ? cause.message : "Could not load fixes.",
            );
        });
    }, 200);
    return () => {
      current = false;
      window.clearTimeout(timer);
    };
  }, [request, query, site, status, revision, page, retry]);
  function filter(change: () => void) {
    setPage(1);
    change();
  }
  return (
    <section
      className="bug-feed"
      aria-label="Suggested fixes"
      data-feed-ready={feed ? true : undefined}
    >
      <div className="fix-feed-toolbar">
        <div className="fix-feed-tabs" role="group" aria-label="Fix status">
          {(
            [
              ["needs_review", "Needs review"],
              ["reviewed", "Reviewed"],
            ] as const
          ).map(([key, label]) => (
            <button
              type="button"
              key={key}
              aria-pressed={status === key}
              onClick={() => filter(() => setStatus(key))}
            >
              {label}
            </button>
          ))}
        </div>
        <div className="fix-feed-filters">
          <Select
            aria-label="Filter by site"
            value={site || null}
            onValueChange={(value) =>
              filter(() => setSite(String(value || "")))
            }
            placeholder="All sites"
            items={{
              "": "All sites",
              ...Object.fromEntries(
                (feed?.projects || []).map((p) => [
                  p.id,
                  failureSurface(p.origin).label.replace(/\/$/, ""),
                ]),
              ),
            }}
          />
          <Button
            variant="ghost"
            onClick={() => {
              if (query) {
                setShowSearch(true);
                searchInput.current?.focus();
              } else setShowSearch((value) => !value);
            }}
            aria-expanded={searchVisible}
          >
            Search
          </Button>
        </div>
      </div>
      {searchVisible ? (
        <Input
          ref={searchInput}
          type="search"
          autoFocus
          aria-label="Search fixes"
          placeholder="Search fixes or URLs"
          value={query}
          onValueChange={(value) => filter(() => setQuery(value))}
        />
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
        query || site ? (
          <p className="bug-feed-empty">No fixes match these filters.</p>
        ) : status === "reviewed" ? (
          <p className="bug-feed-empty">No reviewed fixes yet.</p>
        ) : (
          empty || <p className="bug-feed-empty">No fixes to review.</p>
        )
      ) : null}
      <FindingReports items={feed?.items || []} request={request} />
      {feed && feed.total > feed.pageSize ? (
        <nav aria-label="Fix feed pages" className="bug-feed-pages">
          <Button
            variant="secondary"
            disabled={page === 1}
            onClick={() => setPage((value) => value - 1)}
          >
            Previous
          </Button>
          <span>
            {page} of {Math.ceil(feed.total / feed.pageSize)}
          </span>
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
