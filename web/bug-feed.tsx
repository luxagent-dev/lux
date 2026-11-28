import { Dialog } from "@cloudflare/kumo/components/dialog";
import type { ReactNode } from "react";
import { useEffect, useState, useSyncExternalStore, useRef } from "react";
import { Button } from "@cloudflare/kumo/components/button";
import { Input } from "@cloudflare/kumo/components/input";
import { Select } from "@cloudflare/kumo/components/select";
import {
  IconChevronDownOutline18 as Down,
  IconChevronRightOutline18 as Right,
  IconVideoOutline18 as Video,
} from "nucleo-ui-essential-outline-18";
import type { BugSuggestion } from "../src/autonomous-findings.ts";
import { failureSurface } from "../src/finding-reading.ts";
import type { RequestFn, RunSummary } from "./model.ts";
import { DialogFrame } from "./ui.tsx";
import { FindingEvidence } from "./finding-evidence.tsx";
import type { Evidence } from "../src/domain.ts";

export type BugFeedItem = Pick<
  BugSuggestion,
  | "id"
  | "title"
  | "impact"
  | "suggestedFix"
  | "surface"
  | "createdAt"
  | "evidenceIds"
> & { readAt?: string; hasRecording?: boolean };
export type BugFeedResult = {
  items: BugFeedItem[];
  total: number;
  pageSize: number;
  projects?: { id: string; name: string; origin: string }[];
};
type Reproduction = {
  finding: {
    id: string;
    title: string;
    surface: string;
    steps: string;
    actual: string;
    expected: string;
    suggestedFix?: string;
  };
  evidence: Evidence[];
  recordingUrl?: string;
  expired: boolean;
};
type Viewer =
  | { state: "loading"; id: string }
  | { state: "ready"; id: string; detail: Reproduction }
  | { state: "error"; id: string; message: string };
const subscribeTimeZone = () => () => {};
const clientTimeZone = () => Intl.DateTimeFormat().resolvedOptions().timeZone;
const serverTimeZone = () => "UTC";
function dayKey(value: string, timeZone: string) {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(new Date(value));
  const part = (type: string) => parts.find((p) => p.type === type)!.value;
  return `${part("year")}-${part("month")}-${part("day")}`;
}
function dayLabel(value: string, timeZone: string) {
  const today = dayKey(new Date().toISOString(), timeZone);
  const key = dayKey(value, timeZone);
  if (key === today) return "Today";
  const yesterday = new Date(today + "T12:00:00Z");
  yesterday.setUTCDate(yesterday.getUTCDate() - 1);
  if (key === yesterday.toISOString().slice(0, 10)) return "Yesterday";
  return new Date(value).toLocaleDateString(undefined, {
    timeZone,
    month: "long",
    day: "numeric",
    year: "numeric",
  });
}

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
  const timeZone = useSyncExternalStore(
    subscribeTimeZone,
    clientTimeZone,
    serverTimeZone,
  );
  const [feed, setFeed] = useState<BugFeedResult | undefined>(initialFeed);
  const [page, setPage] = useState(1);
  const [retry, setRetry] = useState(0);
  const [error, setError] = useState("");
  const [query, setQuery] = useState(search);
  const [site, setSite] = useState(projectId);
  const [showSearch, setShowSearch] = useState(false);
  const [status, setStatus] = useState<"needs_review" | "reviewed">(
    "needs_review",
  );
  const reproductionTrigger = useRef<HTMLButtonElement | null>(null);
  const closeViewer = () => {
    setViewer(null);
    requestAnimationFrame(() => {
      if (reproductionTrigger.current?.isConnected)
        reproductionTrigger.current.focus();
    });
  };
  const [viewer, setViewer] = useState<Viewer | null>(null);
  const [readError, setReadError] = useState<{
    id: string;
    message: string;
  } | null>(null);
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
  useEffect(() => {
    if (!viewer || viewer.state !== "loading") return;
    let current = true;
    void request<Reproduction>(`/api/findings/${viewer.id}/reproduction`)
      .then((detail) => {
        if (current) setViewer({ state: "ready", id: viewer.id, detail });
      })
      .catch((cause) => {
        if (current)
          setViewer({
            state: "error",
            id: viewer.id,
            message:
              cause instanceof Error
                ? cause.message
                : "Could not load reproduction.",
          });
      });
    return () => {
      current = false;
    };
  }, [viewer, request]);
  async function markRead(id: string) {
    try {
      const value = await request<{ readAt: string }>(
        `/api/findings/${id}/read`,
        "PUT",
        {},
      );
      setFeed((current) =>
        current
          ? {
              ...current,
              items: current.items.map((item) =>
                item.id === id ? { ...item, readAt: value.readAt } : item,
              ),
            }
          : current,
      );
      setReadError(null);
    } catch {
      setReadError({ id, message: "Could not save read status." });
    }
  }
  useEffect(() => {
    if (viewer?.state === "ready") void markRead(viewer.id);
  }, [viewer]);
  function filter(change: () => void) {
    setPage(1);
    change();
  }
  const groups = new Map<string, { label: string; items: BugFeedItem[] }>();
  for (const item of [...(feed?.items || [])].sort(
    (a, b) =>
      b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id),
  )) {
    const key = dayKey(item.createdAt, timeZone);
    if (!groups.has(key))
      groups.set(key, { label: dayLabel(item.createdAt, timeZone), items: [] });
    groups.get(key)!.items.push(item);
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
            onClick={() => setShowSearch((value) => !value)}
            aria-expanded={showSearch}
          >
            Search
          </Button>
        </div>
      </div>
      {showSearch ? (
        <Input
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
      {readError ? (
        <div role="alert">
          {readError.message}
          <Button variant="ghost" onClick={() => void markRead(readError.id)}>
            Retry read status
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
      {[...groups].map(([key, group]) => (
        <details
          className="bug-feed-day"
          key={key}
          open={key === groups.keys().next().value}
        >
          <summary>
            <Down />
            <h3>{group.label}</h3>
            <span>{group.items.length}</span>
          </summary>
          <div className="bug-feed-day-items">
            {group.items.map((item) => {
              const target = failureSurface(item.surface);
              return (
                <article
                  className="bug-feed-item"
                  key={item.id}
                  data-finding-id={item.id}
                  data-read={!!item.readAt}
                >
                  {!item.readAt ? (
                    <span
                      className="unread-dot"
                      role="img"
                      aria-label="Unread"
                    />
                  ) : null}
                  {target.href ? (
                    <a
                      className="fix-page-url"
                      href={target.href}
                      target="_blank"
                      rel="noopener noreferrer"
                    >
                      {target.label}
                    </a>
                  ) : (
                    <span className="fix-page-url">{target.label}</span>
                  )}
                  <h2>
                    <a href={`#finding/${item.id}`}>{item.title}</a>
                  </h2>
                  <p>{item.impact}</p>
                  <div className="bug-feed-actions">
                    <Button
                      variant="ghost"
                      onClick={(event) => {
                        reproductionTrigger.current = event.currentTarget;
                        setViewer({ state: "loading", id: item.id });
                      }}
                      icon={item.hasRecording ? <Video /> : undefined}
                    >
                      {item.hasRecording
                        ? "Watch reproduction"
                        : "View reproduction"}
                    </Button>
                    <a className="fix-review-link" href={`#finding/${item.id}`}>
                      Review fix
                      <Right />
                    </a>
                  </div>
                </article>
              );
            })}
          </div>
        </details>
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
      <Dialog.Root
        open={!!viewer}
        onOpenChange={(open) => {
          if (!open) closeViewer();
        }}
      >
        {viewer ? (
          <DialogFrame
            id="reproduction-viewer"
            title="Reproduction"
            wide
            onClose={closeViewer}
            footer={
              <>
                <Button variant="secondary" onClick={closeViewer}>
                  Close
                </Button>
                <a
                  className="fix-review-link"
                  href={`#finding/${viewer.id}`}
                  onClick={() => setViewer(null)}
                >
                  Review fix
                  <Right />
                </a>
              </>
            }
          >
            {viewer.state === "loading" ? (
              <p role="status">Loading reproduction…</p>
            ) : viewer.state === "error" ? (
              <div role="alert">
                <p>{viewer.message}</p>
                <Button
                  variant="secondary"
                  onClick={() => setViewer({ state: "loading", id: viewer.id })}
                >
                  Retry
                </Button>
              </div>
            ) : (
              <>
                {readError && readError.id === viewer.id ? (
                  <div role="alert">
                    <p>{readError.message}</p>
                    <Button
                      variant="secondary"
                      onClick={() => void markRead(readError.id)}
                    >
                      Retry read status
                    </Button>
                  </div>
                ) : null}
                <a
                  className="fix-page-url"
                  href={failureSurface(viewer.detail.finding.surface).href}
                  target="_blank"
                  rel="noopener noreferrer"
                >
                  {failureSurface(viewer.detail.finding.surface).label}
                </a>
                <h2>{viewer.detail.finding.title}</h2>
                <div className="fix-reproduction-body">
                  <div className="fix-reproduction-media">
                    {viewer.detail.recordingUrl ? (
                      <Recording url={viewer.detail.recordingUrl} />
                    ) : (
                      <FindingEvidence
                        finding={{
                          title: viewer.detail.finding.title,
                          evidenceIds: viewer.detail.evidence.map((e) => e.id),
                        }}
                        evidence={viewer.detail.evidence}
                        expired={viewer.detail.expired}
                      />
                    )}
                  </div>
                  <div className="fix-reproduction-steps">
                    <h3>Steps to reproduce</h3>
                    <p className="reproduction-steps">
                      {viewer.detail.finding.steps}
                    </p>
                    <h3>What happened</h3>
                    <p>{viewer.detail.finding.actual}</p>
                  </div>
                </div>
              </>
            )}
          </DialogFrame>
        ) : null}
      </Dialog.Root>
    </section>
  );
}
function Recording({ url }: { url: string }) {
  const [error, setError] = useState(false);
  return error ? (
    <div role="alert">
      <p>The recording could not load.</p>
      <Button variant="secondary" onClick={() => setError(false)}>
        Retry recording
      </Button>
    </div>
  ) : (
    <video
      src={url}
      controls
      playsInline
      preload="metadata"
      aria-label="Bug reproduction recording"
      onError={() => setError(true)}
    />
  );
}
