import { isFindingSnoozed } from "../src/finding-snooze-status.ts";
import { date } from "./model.ts";
import { Dialog } from "@cloudflare/kumo/components/dialog";
import { Button } from "@cloudflare/kumo/components/button";
import { useEffect, useState, useSyncExternalStore, useRef } from "react";
import {
  DownIcon as Down,
  NextIcon as Right,
  PlayIcon as Play,
} from "./icons.tsx";
import type { Evidence, Finding } from "../src/domain.ts";
import { failureSurface } from "../src/finding-reading.ts";
import type { RequestFn } from "./model.ts";
import { ControlTooltip, DialogFrame, StatusBadge } from "./ui.tsx";
import { EvidenceGallery } from "./finding-evidence.tsx";
import { FindingText, ReproductionSteps } from "./finding-links.tsx";
export type BugFeedItem = Pick<
  Finding,
  | "id"
  | "tags"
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
  onRead,
  expanded = false,
  focusFallback,
}: {
  items: BugFeedItem[];
  request: RequestFn;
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
  const [copied, setCopied] = useState(false);
  const viewed = viewer
    ? items.find((item) => item.id === viewer.id)
    : undefined;
  const viewerTitle =
    viewer?.state === "ready"
      ? viewer.detail.finding.title
      : viewed?.title || "Reproduction";
  const viewerSurface = failureSurface(
    viewer?.state === "ready"
      ? viewer.detail.finding.surface
      : viewed?.surface || "",
  );
  const viewerContext = viewerSurface.href ? (
    <>
      <a href={viewerSurface.href} target="_blank" rel="noopener noreferrer">
        {viewerSurface.label}
      </a>
      {viewed ? ` · Found ${date(viewed.createdAt)}` : null}
    </>
  ) : viewed ? (
    `Found ${date(viewed.createdAt)}`
  ) : undefined;
  const copySteps = (steps: string) =>
    navigator.clipboard.writeText(steps).then(
      () => {
        setCopied(true);
        setTimeout(() => setCopied(false), 2000);
      },
      () => undefined,
    );
  const [readError, setReadError] = useState<{
    id: string;
    message: string;
  } | null>(null);
  useEffect(() => {
    if (viewer?.state !== "loading") return;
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
    ["critical", "high", "medium", "low"].indexOf(item.severity || "") >>> 0;
  for (const item of [...items].sort(
    (a, b) =>
      b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id),
  )) {
    const key = dayKey(item.createdAt, timeZone);
    if (!groups.has(key))
      groups.set(key, { label: dayLabel(item.createdAt, timeZone), items: [] });
    groups.get(key)!.items.push(item);
  }
  // Within a day, the most severe findings come first.
  for (const group of groups.values())
    group.items.sort((a, b) => severityRank(a) - severityRank(b));
  return (
    <div className="finding-reports finding-reports-feed">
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
            <Down />
            <h3>{group.label}</h3>
            <span>{group.items.length}</span>
          </summary>
          <div className="bug-feed-day-items">
            {group.items.map((item) => {
              const target = failureSurface(item.surface),
                read = !!(item.readAt || readTimes[item.id]);
              const watch = (event: { currentTarget: HTMLButtonElement }) => {
                reproductionTrigger.current = event.currentTarget;
                setViewer({ state: "loading", id: item.id });
              };
              const page = target.href ? (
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
              );
              // Fix cards lead with the reproduction and keep every part in one
              // reading column, so wide screens have no stranded actions.
              return (
                <article
                  className="bug-feed-item fix-card"
                  key={item.id}
                  data-finding-id={item.id}
                  data-read={read}
                >
                  {!read ? (
                    <span
                      className="unread-dot"
                      role="img"
                      aria-label="Unread"
                    />
                  ) : null}
                  <ControlTooltip label="Watch reproduction">
                    <Button
                      variant="secondary"
                      shape="square"
                      className="reproduction-button"
                      icon={<Play />}
                      aria-label="Watch reproduction"
                      onClick={watch}
                    />
                  </ControlTooltip>
                  <div className="fix-card-body">
                    <div className="finding-report-context">
                      {item.severity ? (
                        <StatusBadge value={item.severity} />
                      ) : null}
                      {page}
                    </div>
                    <h2>
                      <a href={`#finding/${item.id}`}>{item.title}</a>
                    </h2>
                    <a className="fix-review-link" href={`#finding/${item.id}`}>
                      Review report
                      <Right />
                    </a>
                    {isFindingSnoozed(item) ? (
                      <p className="finding-snooze-until">
                        Snoozed until {date(item.snoozedUntil!)}.
                      </p>
                    ) : null}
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
            title={viewerTitle}
            description={viewerContext}
            wide
            onClose={closeViewer}
            footer={
              <>
                {viewer.state === "ready" && viewer.detail.finding.steps ? (
                  <Button
                    variant="ghost"
                    className="reproduction-copy"
                    onClick={() => void copySteps(viewer.detail.finding.steps)}
                  >
                    {copied ? "Copied" : "Copy steps"}
                  </Button>
                ) : null}
                <a
                  className="fix-review-link"
                  href={`#finding/${viewer.id}`}
                  onClick={() => setViewer(null)}
                >
                  Review report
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
                <div className="fix-reproduction-body">
                  <div className="fix-reproduction-media">
                    {viewer.detail.recordingUrl ? (
                      <Recording url={viewer.detail.recordingUrl} />
                    ) : (
                      <EvidenceGallery
                        title={viewer.detail.finding.title}
                        evidence={viewer.detail.evidence}
                        expired={viewer.detail.expired}
                      />
                    )}
                  </div>
                  <div className="fix-reproduction-steps">
                    <section>
                      <h3>Steps</h3>
                      <ReproductionSteps text={viewer.detail.finding.steps} />
                    </section>
                    {viewer.detail.finding.expected ? (
                      <section>
                        <h3>Expected</h3>
                        <p>
                          <FindingText text={viewer.detail.finding.expected} />
                        </p>
                      </section>
                    ) : null}
                    <section>
                      <h3>What happened</h3>
                      <p>
                        <FindingText text={viewer.detail.finding.actual} />
                      </p>
                    </section>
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
