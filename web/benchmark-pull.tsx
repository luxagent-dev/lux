import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";
import type { BenchmarkFeedback } from "../src/benchmark-feedback.ts";
import {
  decisionLabels,
  type BenchmarkPull,
  type Benchmarks,
} from "../src/benchmark-inputs.ts";
import type { BenchmarkPullDetail } from "../src/benchmark-pull.ts";
import type { AdminRequest } from "./admin-form.tsx";
import { Button } from "./arc/button.tsx";
import {
  Author,
  PlaceLink,
  PullName,
  commitUrl,
  fileUrl,
  pullTabs,
  pullUrl,
  treeUrl,
  type Place,
} from "./benchmark-links.tsx";
import { day, fixFacts, runFacts } from "./benchmark-panel.tsx";
import { Counts } from "./diff-line.tsx";
import { Patch } from "./fix-review.tsx";
import {
  ActivityIcon,
  ArrowLeftIcon,
  ArrowRightIcon,
  CommentIcon,
  DownIcon,
  FilesIcon,
  OpenIcon,
  UpIcon,
} from "./icons.tsx";
import { Avatar } from "./personal-menu.tsx";
import { PullStatus } from "./pull-status.tsx";
import { ReviewMarkdown } from "./review-markdown.tsx";
import { ControlTooltip } from "./ui.tsx";

type Item = BenchmarkFeedback["items"][number];
const sections = {
  conversation: ["Conversation", CommentIcon],
  files: ["Files changed", FilesIcon],
  run: ["Run", ActivityIcon],
} as const;
const reviewed: Record<string, string> = {
  approved: "Approved",
  changes_requested: "Requested changes",
  dismissed: "Dismissed",
};

/** Leaves the year out until it would be needed to tell two dates apart. */
const recent = (date: string | null) =>
  date && Date.now() - Date.parse(date) < 300 * 86400000
    ? day(date).split(",")[0]!
    : day(date);

function Failed({ error, again }: { error: string; again: () => void }) {
  return (
    <p role="alert">
      {error} <Button onClick={again}>Try again</Button>
    </p>
  );
}

function Note({
  author,
  bot,
  reply = false,
  label,
  when,
  children,
}: {
  author: string | null;
  bot: boolean;
  reply?: boolean;
  label: ReactNode;
  when: ReactNode;
  children?: ReactNode;
}) {
  const name = author
    ? bot
      ? author.replace(/\[bot\]$/, "")
      : author
    : "Deleted user";
  return (
    <article className={`fix-note${reply ? " benchmark-reply" : ""}`}>
      <header>
        {author ? (
          <Author login={author}>
            <Avatar label={name} />
            <strong>{name}</strong>
          </Author>
        ) : (
          <>
            <Avatar label={name} />
            <strong>{name}</strong>
          </>
        )}
        {bot && <span>Bot</span>}
        {label}
        <span className="benchmark-when">{when}</span>
      </header>
      {children && <div>{children}</div>}
    </article>
  );
}

function FeedbackNote({ item, pull }: { item: Item; pull: BenchmarkPull }) {
  const { path, line, commit } = item;
  const date = (
    <time dateTime={item.createdAt} title={item.createdAt}>
      {recent(item.createdAt)}
    </time>
  );
  // A line on the old side isn't in the saved commit, so open the comment there.
  const source =
    path && commit && item.side !== "LEFT"
      ? fileUrl(pull.repository, commit, path, line)
      : item.url;
  return (
    <Note
      author={item.author}
      bot={item.origin === "automated"}
      reply={!!item.replyTo}
      label={
        <>
          <span data-review={item.reviewState?.toUpperCase()}>
            {reviewed[item.reviewState ?? ""] ??
              (item.replyTo ? "Replied" : "Commented")}
          </span>
          {item.kind === "review" && commit && (
            <a href={commitUrl(pull.repository, commit)}>
              <code>{commit.slice(0, 7)}</code>
            </a>
          )}
        </>
      }
      when={
        <>
          {item.editedAt && "Edited · "}
          {item.deletedAt ? (
            date
          ) : (
            <a href={item.url} aria-label={`${day(item.createdAt)}, on GitHub`}>
              {date}
            </a>
          )}
        </>
      }
    >
      {path && !item.replyTo && (
        <a href={item.deletedAt ? undefined : source}>
          <code>
            {path}
            {line ? ` · L${line}` : ""}
          </code>
        </a>
      )}
      {item.deletedAt ? (
        <p>Deleted on GitHub</p>
      ) : (
        item.text && (
          <ReviewMarkdown base={item.url}>{item.text}</ReviewMarkdown>
        )
      )}
    </Note>
  );
}

// A push between two pages of files would mix two versions in one list.
const sameCommit = (first: BenchmarkPullDetail, page: BenchmarkPullDetail) =>
  first.sha === page.sha;

/** Reads again after a failure, and ignores an answer for an earlier request. */
function useRead<T>(read: (() => Promise<T>) | undefined) {
  const [state, setState] = useState<{ data?: T; error?: string }>({});
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    if (!read) return;
    let current = true;
    setState((old) => ({ data: old.data }));
    read().then(
      (data) => current && setState({ data }),
      (error: Error) =>
        current && setState((old) => ({ ...old, error: error.message })),
    );
    return () => {
      current = false;
    };
  }, [read, attempt]);
  return { ...state, again: () => setAttempt((n) => n + 1) };
}

/** Loads the first page, then adds one page at a time. A page that doesn't
 * belong with the first one starts the list again. */
function usePages<T extends { next: string | null }>(
  enabled: boolean,
  load: (cursor: string | null) => Promise<T>,
  belongs?: (first: T, page: T) => boolean,
) {
  const [pages, setPages] = useState<T[]>([]);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);
  const busy = useRef(false);
  const first = useRef<T>(undefined);
  const more = useCallback(
    async (cursor: string | null) => {
      if (busy.current) return;
      busy.current = true;
      setLoading(true);
      setError("");
      try {
        let page = await load(cursor);
        if (cursor && first.current && belongs?.(first.current, page) === false)
          page = await load((cursor = null));
        if (!cursor) first.current = page;
        setPages((old) => (cursor ? [...old, page] : [page]));
      } catch (failure) {
        setError((failure as Error).message);
      } finally {
        busy.current = false;
        setLoading(false);
      }
    },
    [load, belongs],
  );
  const started = pages.length > 0;
  useEffect(() => {
    if (enabled && !started) void more(null);
  }, [enabled, started, more]);
  const next = pages.at(-1)?.next ?? null;
  return { pages, error, loading, next, more: () => more(next) };
}

function Files({
  files,
  detail,
  pull,
}: {
  files: ReturnType<
    typeof usePages<BenchmarkPullDetail & { next: string | null }>
  >;
  detail?: BenchmarkPullDetail;
  pull: BenchmarkPull;
}) {
  const [folded, setFolded] = useState(new Set<string>());
  const first = files.pages[0];
  const url = pullUrl(pull.repository, pull.number);
  return (
    <div className="fix-files">
      {first && (
        <div className="fix-summary">
          <strong>
            {first.changedFiles}{" "}
            {first.changedFiles === 1 ? "file changed" : "files changed"}
          </strong>
          <Counts add={first.additions} del={first.deletions} />
        </div>
      )}
      {files.pages.flatMap((page) =>
        page.files.map((file) => {
          const name = file.filename;
          const open = !folded.has(name);
          const slash = name.lastIndexOf("/") + 1;
          return (
            <section key={name} className="fix-file">
              <header>
                <Button
                  className="fix-filename"
                  variant="ghost"
                  aria-expanded={open}
                  icon={<DownIcon />}
                  onClick={() => {
                    const next = new Set(folded);
                    if (open) next.add(name);
                    else next.delete(name);
                    setFolded(next);
                  }}
                >
                  <span>
                    {file.previous_filename && `${file.previous_filename} → `}
                    {name.slice(0, slash)}
                    <strong>{name.slice(slash)}</strong>
                  </span>
                  <Counts add={file.additions} del={file.deletions} />
                </Button>
                {file.status !== "removed" && (
                  <a
                    className="benchmark-source"
                    href={fileUrl(page.repository, page.sha, name)}
                    aria-label={`${name} on GitHub`}
                  >
                    <OpenIcon />
                  </a>
                )}
              </header>
              {open && (
                <Patch
                  file={file}
                  review={{ url, sha: page.sha }}
                  comments={[]}
                />
              )}
            </section>
          );
        }),
      )}
      {files.error ? (
        <Failed error={files.error} again={files.more} />
      ) : files.loading ? (
        <p role="status">Loading files…</p>
      ) : files.next ? (
        <Button onClick={files.more}>Load more files</Button>
      ) : (
        detail?.changedFiles === 0 && <p>No files changed</p>
      )}
    </div>
  );
}

export function PullView({
  result,
  run,
  place,
  go,
  neighbors,
  request,
  canRead,
}: {
  result: Benchmarks["results"][number] & { pull: BenchmarkPull };
  run?: Benchmarks["runs"][number];
  place: Place;
  go: (to: Place) => void;
  /** The pull requests in the open list, in its order. */
  neighbors: string[];
  request: AdminRequest;
  /** Saved comments are for owners and admins. */
  canRead: boolean;
}) {
  const { pull, id } = result;
  const api = `/api/operator/benchmarks/results/${id}`;
  const readDetail = useCallback(
    () => request<BenchmarkPullDetail>(`${api}/pull`),
    [request, api],
  );
  const live = useRead(readDetail);
  const detail = live.data;
  const loadFeedback = useCallback(
    async (cursor: string | null) => {
      const page = await request<BenchmarkFeedback>(
        `${api}/feedback${cursor ? `?cursor=${cursor}` : ""}`,
      );
      return { ...page, next: page.nextCursor };
    },
    [request, api],
  );
  const feedback = usePages(canRead, loadFeedback);
  const loadFiles = useCallback(
    async (cursor: string | null) => {
      const page = Number(cursor ?? 1);
      const read = await request<BenchmarkPullDetail>(
        `${api}/pull?files=${page}`,
      );
      return { ...read, next: read.hasMore ? String(page + 1) : null };
    },
    [request, api],
  );
  const files = usePages(place.tab === "files", loadFiles, sameCommit);
  const saved = feedback.pages[0];
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => heading.current?.focus({ preventScroll: true }), []);

  const at = neighbors.indexOf(id);
  const step = (by: number, label: string, icon: ReactNode) => {
    const to = neighbors[at + by];
    return (
      <ControlTooltip label={label}>
        <Button
          size="sm"
          variant="ghost"
          shape="square"
          aria-label={label}
          disabled={at < 0 || !to}
          icon={icon}
          onClick={() => go({ ...place, pr: to!, tab: "conversation" })}
        />
      </ControlTooltip>
    );
  };
  const counts = {
    conversation:
      saved?.checkedAt && !saved.unavailable
        ? saved.counts.human + saved.counts.automated + saved.counts.unknown
        : undefined,
    files: detail?.changedFiles,
    run: undefined,
  };
  const { repository, number } = pull;
  const open = pull.state === "open";
  return (
    <section
      className="benchmark-pull fix-detail"
      aria-label={`${repository} #${number}`}
    >
      <div className="benchmark-pull-bar">
        <PlaceLink to={{ ...place, pr: null, tab: "conversation" }} go={go}>
          <ArrowLeftIcon /> Back to PRs
        </PlaceLink>
        {at >= 0 && (
          <span>
            {at + 1} of {neighbors.length}
          </span>
        )}
        {step(-1, "Previous pull request", <UpIcon />)}
        {step(1, "Next pull request", <DownIcon />)}
      </div>
      <div className="fix-intro">
        <PullName repository={repository} number={number} />
        <h2 className="fix-title" tabIndex={-1} ref={heading}>
          {pull.title}
        </h2>
        <div className="fix-branches">
          <PullStatus state={pull.state ?? "pending"} />
          <span>
            <Author login={pull.author} />
            {detail && (
              <>
                {pull.state === "merged" ? " merged " : " wants to merge "}
                <a href={pullUrl(repository, number, "/commits")}>
                  {detail.commits} {detail.commits === 1 ? "commit" : "commits"}
                </a>{" "}
                from
              </>
            )}
          </span>
          {detail && (
            <div>
              {/* A merged branch is often deleted. Its last commit stays. */}
              <a
                href={
                  open && detail.branchRepository
                    ? treeUrl(detail.branchRepository, detail.branch)
                    : treeUrl(repository, detail.sha)
                }
              >
                <code>{detail.branch}</code>
              </a>
              <ArrowRightIcon aria-label="into" aria-hidden={false} />
              <a href={treeUrl(repository, detail.target)}>
                <code>{detail.target}</code>
              </a>
            </div>
          )}
        </div>
      </div>
      <div
        className="fix-tabs"
        role="tablist"
        aria-label="Pull request sections"
      >
        {pullTabs.map((tab, i) => {
          const [label, Icon] = sections[tab];
          return (
            <Button
              key={tab}
              role="tab"
              id={`benchmark-tab-${tab}`}
              aria-controls="benchmark-tab-panel"
              aria-selected={place.tab === tab}
              tabIndex={place.tab === tab ? 0 : -1}
              variant="ghost"
              onClick={() => place.tab !== tab && go({ ...place, tab })}
              onKeyDown={(event) => {
                const by = { ArrowRight: 1, ArrowLeft: pullTabs.length - 1 }[
                  event.key
                ];
                if (!by) return;
                event.preventDefault();
                const next = (i + by) % pullTabs.length;
                go({ ...place, tab: pullTabs[next]! });
                event.currentTarget.parentElement
                  ?.querySelectorAll("button")
                  [next]?.focus();
              }}
            >
              <Icon />
              {label}
              {counts[tab] !== undefined && <span>{counts[tab]}</span>}
            </Button>
          );
        })}
      </div>
      <div
        id="benchmark-tab-panel"
        role="tabpanel"
        aria-labelledby={`benchmark-tab-${place.tab}`}
        tabIndex={0}
      >
        {place.tab === "conversation" && (
          <div className="fix-timeline">
            <Note
              author={pull.author}
              bot={detail?.bot ?? false}
              label="opened this pull request"
              when={
                <a
                  href={pull.url}
                  aria-label={`${day(pull.openedAt)}, on GitHub`}
                >
                  {recent(pull.openedAt)}
                </a>
              }
            >
              {live.error ? (
                <Failed error={live.error} again={live.again} />
              ) : !detail ? (
                <p role="status">Loading description…</p>
              ) : detail.description.trim() ? (
                <ReviewMarkdown base={pull.url}>
                  {detail.description}
                </ReviewMarkdown>
              ) : (
                <p>No description provided.</p>
              )}
            </Note>
            {feedback.pages.flatMap((page) =>
              page.items.map((item) => (
                <FeedbackNote
                  key={`${item.kind}-${item.id}`}
                  item={item}
                  pull={pull}
                />
              )),
            )}
            {!canRead ? (
              <p>Only owners and admins can read saved comments.</p>
            ) : feedback.error ? (
              <Failed error={feedback.error} again={feedback.more} />
            ) : feedback.loading ? (
              <p role="status">Loading comments…</p>
            ) : saved?.unavailable ? (
              <p>
                Comments are hidden. GitHub no longer shows this repository.
              </p>
            ) : saved && !saved.checkedAt ? (
              <p>Lux hasn’t finished reading the comments yet.</p>
            ) : (
              feedback.next && (
                <Button onClick={feedback.more}>Show more comments</Button>
              )
            )}
          </div>
        )}
        {place.tab === "files" && (
          <Files files={files} detail={detail} pull={pull} />
        )}
        {place.tab === "run" && (
          <div className="benchmark-run-facts">
            {runFacts(run, [
              ["Result", decisionLabels[result.decision]],
              ...(result.findingId
                ? ([
                    [
                      "Finding",
                      "View finding",
                      `/#finding/${result.findingId}`,
                    ],
                  ] as [string, ReactNode, string][])
                : []),
            ])}
            {fixFacts(pull)}
          </div>
        )}
      </div>
    </section>
  );
}
