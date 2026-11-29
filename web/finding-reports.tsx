import { Dialog } from "@cloudflare/kumo/components/dialog";
import { Button } from "@cloudflare/kumo/components/button";
import {
  useEffect,
  useState,
  useSyncExternalStore,
  useRef,
  type ReactNode,
} from "react";
import {
  IconChevronDownOutline18 as Down,
  IconChevronRightOutline18 as Right,
  IconVideoOutline18 as Video,
} from "nucleo-ui-essential-outline-18";
import type { Evidence, Finding } from "../src/domain.ts";
import { failureSurface } from "../src/finding-reading.ts";
import type { RequestFn } from "./model.ts";
import { DialogFrame, StatusBadge } from "./ui.tsx";
import { FindingEvidence } from "./finding-evidence.tsx";
export type BugFeedItem = Pick<
  Finding,
  | "id"
  | "title"
  | "impact"
  | "suggestedFix"
  | "surface"
  | "createdAt"
  | "evidenceIds"
> & {
  readAt?: string;
  hasRecording?: boolean;
  severity?: Finding["severity"];
  status?: Finding["status"];
  actual?: string;
};
function reviewLabel(item?: Pick<BugFeedItem, "status" | "suggestedFix">) {
  return item?.suggestedFix && item.status !== "suspected"
    ? "Review fix"
    : "Review report";
}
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

export function FindingReports({
  items,
  request,
  variant = "feed",
  tools,
  selection,
  onRead,
  expanded = false,
  focusFallback,
}: {
  items: BugFeedItem[];
  request: RequestFn;
  variant?: "feed" | "inbox";
  tools?: (item: BugFeedItem) => ReactNode;
  selection?: { render: (item: BugFeedItem) => ReactNode };
  onRead?: (id: string, readAt: string) => void;
  expanded?: boolean;
  focusFallback?: () => void;
}) {
  const timeZone = useSyncExternalStore(
    subscribeTimeZone,
    clientTimeZone,
    serverTimeZone,
  );
  const [readTimes, setReadTimes] = useState<Record<string, string>>({});
  const reproductionTrigger = useRef<HTMLButtonElement | null>(null);
  const closeViewer = () => {
    setViewer(null);
    requestAnimationFrame(() => {
      if (reproductionTrigger.current?.isConnected)
        reproductionTrigger.current.focus();
      else focusFallback?.();
    });
  };
  const [viewer, setViewer] = useState<Viewer | null>(null);
  const [readError, setReadError] = useState<{
    id: string;
    message: string;
  } | null>(null);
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
      setReadTimes((current) => ({ ...current, [id]: value.readAt }));
      onRead?.(id, value.readAt);
      setReadError(null);
    } catch {
      setReadError({ id, message: "Could not save read status." });
    }
  }
  useEffect(() => {
    if (viewer?.state === "ready") void markRead(viewer.id);
  }, [viewer]);
  const groups = new Map<string, { label: string; items: BugFeedItem[] }>();
  const severityRank = (item: BugFeedItem) =>
    variant === "feed"
      ? ["critical", "high", "medium", "low"].indexOf(item.severity || "") >>> 0
      : 0;
  for (const item of [...items].sort(
    (a, b) =>
      b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id),
  )) {
    const key = dayKey(item.createdAt, timeZone);
    if (!groups.has(key))
      groups.set(key, { label: dayLabel(item.createdAt, timeZone), items: [] });
    groups.get(key)!.items.push(item);
  }
  // Within a day, the feed puts the most severe fixes first.
  for (const group of groups.values())
    group.items.sort((a, b) => severityRank(a) - severityRank(b));
  const DayHeading = variant === "inbox" ? "h2" : "h3";
  const ItemHeading = variant === "inbox" ? "h3" : "h2";
  return (
    <div className={`finding-reports finding-reports-${variant}`}>
      {readError ? (
        <div role="alert">
          {readError.message}
          <Button variant="ghost" onClick={() => void markRead(readError.id)}>
            Retry read status
          </Button>
        </div>
      ) : null}
      {[...groups].map(([key, group]) => (
        <details
          className="bug-feed-day"
          data-feed-day={key}
          key={key}
          open={expanded || key === groups.keys().next().value}
        >
          <summary>
            <Down strokeWidth={1} />
            <DayHeading>{group.label}</DayHeading>
            <span>{group.items.length}</span>
          </summary>
          <div className="bug-feed-day-items">
            {group.items.map((item) => {
              const target = failureSurface(item.surface),
                read = !!(item.readAt || readTimes[item.id]);
              return (
                <article
                  className="bug-feed-item"
                  key={item.id}
                  data-finding-id={item.id}
                  data-read={read}
                >
                  <div className="finding-report-top">
                    {selection?.render(item)}
                    {variant === "feed" && !read ? (
                      <span
                        className="unread-dot"
                        role="img"
                        aria-label="Unread"
                      />
                    ) : null}
                    {variant === "feed" && item.severity ? (
                      <StatusBadge value={item.severity} />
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
                    <div className="finding-report-tools">
                      {variant === "inbox" && !read ? (
                        <span
                          className="unread-dot"
                          role="img"
                          aria-label="Unread"
                        />
                      ) : null}
                      {tools?.(item)}
                    </div>
                  </div>
                  <ItemHeading>
                    <a href={`#finding/${item.id}`}>{item.title}</a>
                  </ItemHeading>
                  {item.impact || item.actual ? (
                    <p>{item.impact || item.actual}</p>
                  ) : null}
                  <div className="finding-report-footer">
                    {variant === "inbox" || item.status === "suspected" ? (
                      <div className="finding-report-meta">
                        {variant === "inbox" ? (
                          <>
                            <span
                              className={`finding-severity ${item.severity || ""}`}
                            >
                              {item.severity
                                ? item.severity[0]!.toUpperCase() +
                                  item.severity.slice(1) +
                                  " severity"
                                : null}
                            </span>
                            <time dateTime={item.createdAt}>
                              {new Date(item.createdAt).toLocaleTimeString(
                                undefined,
                                {
                                  timeZone,
                                  hour: "numeric",
                                  minute: "2-digit",
                                },
                              )}
                            </time>
                          </>
                        ) : null}
                        {item.status === "suspected" ? (
                          <span>Needs verification</span>
                        ) : null}
                      </div>
                    ) : null}
                    <div className="bug-feed-actions">
                      <Button
                        variant="ghost"
                        onClick={(event) => {
                          reproductionTrigger.current = event.currentTarget;
                          setViewer({ state: "loading", id: item.id });
                        }}
                        icon={
                          item.hasRecording ? (
                            <Video strokeWidth={1} />
                          ) : undefined
                        }
                      >
                        {item.hasRecording
                          ? "Watch reproduction"
                          : variant === "inbox"
                            ? "View evidence"
                            : "View reproduction"}
                      </Button>
                      <a
                        className="fix-review-link"
                        href={`#finding/${item.id}`}
                      >
                        {reviewLabel(item)}
                        <Right strokeWidth={1} />
                      </a>
                    </div>
                  </div>
                </article>
              );
            })}
          </div>
        </details>
      ))}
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
                  {reviewLabel(items.find((item) => item.id === viewer.id))}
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
    </div>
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
