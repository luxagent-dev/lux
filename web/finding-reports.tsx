import { isFindingSnoozed } from "../src/finding-snooze-inputs.ts";
import { date } from "./model.ts";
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
  DownIcon as Down,
  NextIcon as Right,
  VideoIcon as Video,
} from "./icons.tsx";
import type { Evidence, Finding } from "../src/domain.ts";
import {
  failureSurface,
  findingReviewLabel,
  findingVerificationLabel,
} from "../src/finding-reading.ts";
import type { FindingQueue, RequestFn } from "./model.ts";
import { DialogFrame, StatusBadge } from "./ui.tsx";
import { FindingEvidence } from "./finding-evidence.tsx";
import { ReproductionSteps } from "./finding-links.tsx";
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
  verificationRunId?: string;
  actual?: string;
  queueState?: Finding["queueState"];
  snoozedUntil?: string;
  note?: string;
};

// A short preview keeps inbox cards compact. The finding page shows the note.
const notePreview = (note: string) => {
  const line = note.split("\n", 1)[0]!;
  return line.length > 140 || line !== note
    ? `${line.slice(0, 140).trimEnd()}…`
    : line;
};

const severityLevels = {
  low: { bars: 1, label: "Low severity" },
  medium: { bars: 2, label: "Medium severity" },
  high: { bars: 3, label: "High severity" },
  critical: { bars: 4, label: "Critical severity" },
} satisfies Record<Finding["severity"], { bars: number; label: string }>;

function FindingSeverity({ severity }: { severity: Finding["severity"] }) {
  const level = severityLevels[severity];
  return (
    <span className="finding-severity" data-severity={severity}>
      <span className="finding-severity-meter" aria-hidden="true">
        {[1, 2, 3, 4].map((bar) => (
          <span key={bar} data-active={bar <= level.bars} />
        ))}
      </span>
      {level.label}
    </span>
  );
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
  workflow,
  queryOrder = false,
}: {
  items: BugFeedItem[];
  request: RequestFn;
  variant?: "feed" | "inbox";
  tools?: (item: BugFeedItem) => ReactNode;
  selection?: { render: (item: BugFeedItem) => ReactNode };
  onRead?: (id: string, readAt: string) => void;
  expanded?: boolean;
  focusFallback?: () => void;
  workflow?: FindingQueue["workflow"];
  queryOrder?: boolean;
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
  for (const item of queryOrder
    ? items
    : [...items].sort(
        (a, b) =>
          b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id),
      )) {
    const key = queryOrder ? "ordered" : dayKey(item.createdAt, timeZone);
    if (!groups.has(key))
      groups.set(key, { label: dayLabel(item.createdAt, timeZone), items: [] });
    groups.get(key)!.items.push(item);
  }
  // Within a day, the feed puts the most severe fixes first.
  for (const group of groups.values())
    if (!queryOrder)
      group.items.sort((a, b) => severityRank(a) - severityRank(b));
  const Group = queryOrder ? "section" : "details";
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
        <Group
          className="bug-feed-day"
          data-feed-day={key}
          key={key}
          {...(queryOrder
            ? {}
            : { open: expanded || key === groups.keys().next().value })}
        >
          {!queryOrder ? (
            <summary>
              <Down />
              <DayHeading>{group.label}</DayHeading>
              <span>{group.items.length}</span>
            </summary>
          ) : null}
          <div className="bug-feed-day-items">
            {group.items.map((item) => {
              const target = failureSurface(item.surface),
                read = !!(item.readAt || readTimes[item.id]);
              const workflowState = workflow?.find(
                (state) => state.key === (item.queueState || "triage"),
              );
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
                      {queryOrder ? (
                        <time
                          className="finding-created"
                          dateTime={item.createdAt}
                          title={date(item.createdAt)}
                        >
                          {new Date(item.createdAt).toLocaleDateString(
                            undefined,
                            { timeZone, month: "short", day: "numeric" },
                          )}
                        </time>
                      ) : null}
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
                  {isFindingSnoozed(item) ? (
                    <p className="finding-snooze-until">
                      Snoozed until {date(item.snoozedUntil!)}.
                    </p>
                  ) : null}
                  {variant === "inbox" && item.note ? (
                    <p className="finding-card-note">
                      <span>Note</span> {notePreview(item.note)}
                    </p>
                  ) : null}
                  <div className="finding-report-footer">
                    {variant === "inbox" ||
                    item.status === "suspected" ||
                    item.verificationRunId ? (
                      <div className="finding-report-meta">
                        <div className="finding-report-classification">
                          {variant === "inbox" && item.severity ? (
                            <FindingSeverity severity={item.severity} />
                          ) : null}
                          {item.status === "suspected" ||
                          item.verificationRunId ? (
                            <span>
                              {findingVerificationLabel(item) === "verified"
                                ? "Verified"
                                : "Reported"}
                            </span>
                          ) : null}
                        </div>
                        {variant === "inbox" && workflowState ? (
                          <span className="finding-workflow-state">
                            {workflowState.name}
                          </span>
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
                        icon={item.hasRecording ? <Video /> : undefined}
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
                        {findingReviewLabel(item)}
                        <Right />
                      </a>
                    </div>
                  </div>
                </article>
              );
            })}
          </div>
        </Group>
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
              <a
                className="fix-review-link"
                href={`#finding/${viewer.id}`}
                onClick={() => setViewer(null)}
              >
                {findingReviewLabel(
                  items.find((item) => item.id === viewer.id),
                )}
              </a>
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
                    <ReproductionSteps text={viewer.detail.finding.steps} />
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
