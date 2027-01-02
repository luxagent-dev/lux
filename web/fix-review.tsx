import {
  createContext,
  useContext,
  Fragment,
  useEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { Counts, DiffLine } from "./diff-line.tsx";
import type { ReviewChanges } from "../src/review-changes.ts";
import { reviewPatch } from "../src/review-patch.ts";
import type { Review, ReviewFeed } from "../src/reviews.ts";
import { Button } from "./arc/button.tsx";
import { InputArea } from "./arc/field.tsx";
import {
  CommentIcon,
  CommitIcon,
  ChecksIcon,
  FilesIcon,
  DownIcon,
  PlusIcon,
} from "./icons.tsx";
import type { RequestFn } from "./model.ts";
import {
  Checks,
  Commits,
  Conversation,
  PullBody,
  Message,
  type Note,
} from "./fix-conversation.tsx";
import { readFailure, transientRead } from "./read-error.tsx";
import { NativeSelect } from "./ui.tsx";
import { Checkbox } from "./uiarc/checkbox/checkbox";

type Location = { path: string; line: number; side: "LEFT" | "RIGHT" };
type Comment = (
  text: string,
  requestId: string,
  location?: Location,
) => Promise<void>;
const sections = [
  ["conversation", "Conversation", CommentIcon],
  ["commits", "Commits", CommitIcon],
  ["checks", "Checks", ChecksIcon],
  ["files", "Files changed", FilesIcon],
] as const;
type Tab = (typeof sections)[number][0];
type Draft = {
  text: string;
  receipt?: string;
  location?: Location;
  number: string;
  sha: string;
  target: string;
};
export function useReviewDrafts() {
  const [items] = useState(() => new Map<string, Draft>());
  const [count, setCount] = useState(0);
  function update(key: string, draft?: Draft) {
    if (draft?.text) items.set(key, draft);
    else items.delete(key);
    setCount(items.size);
  }
  return { items, dirty: count > 0, update };
}
type Drafts = ReturnType<typeof useReviewDrafts>;

export function UnsentComments({
  drafts,
  number,
  current,
}: {
  drafts: Drafts;
  number: string;
  /** The open revision, whose comments are still in their own fields. */
  current?: Pick<Draft, "sha" | "target">;
}) {
  return [...drafts.items.entries()]
    .filter(
      ([, draft]) =>
        draft.number === number &&
        (draft.sha !== current?.sha || draft.target !== current.target),
    )
    .map(([key, draft]) => (
      // With no open review, the text is what someone came back for.
      <details key={key} className="unsent-comment" open={!current}>
        <summary>
          Unsent comment
          {draft.location &&
            ` on ${draft.location.path}, line ${draft.location.line}`}
          {current && ` · commit ${draft.sha.slice(0, 10)}`}
        </summary>
        <p>{draft.text}</p>
        <Button onClick={() => drafts.update(key)}>Discard comment</Button>
      </details>
    ));
}
const DraftContext = createContext<
  (Drafts & Pick<Draft, "number" | "sha" | "target">) | null
>(null);

function Composer({
  post,
  location,
  cancel,
}: {
  post: Comment;
  location?: Location;
  cancel?: () => void;
}) {
  const {
    items: drafts,
    update,
    number,
    sha,
    target,
  } = useContext(DraftContext)!;
  const key = JSON.stringify([number, sha, target, location]);
  const save = (text: string, receipt?: string) =>
    update(key, { text, receipt, number, sha, target, location });
  const [text, setText] = useState(() => drafts.get(key)?.text ?? "");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  return (
    <form
      className="fix-compose"
      onSubmit={async (event) => {
        event.preventDefault();
        if (busy || !text.trim()) return;
        setBusy(true);
        setError("");
        try {
          const receipt = drafts.get(key)?.receipt ?? crypto.randomUUID();
          save(text, receipt);
          await post(text.trim(), receipt, location);
          if (drafts.get(key)?.receipt === receipt) update(key);
          setText("");
          cancel?.();
        } catch (e) {
          setError((e as Error).message);
        } finally {
          setBusy(false);
        }
      }}
    >
      <InputArea
        label={
          location
            ? `Comment on ${location.path}, line ${location.line}`
            : "Comment"
        }
        autoFocus={!!location}
        placeholder={location ? "Comment on this line…" : "Add a comment…"}
        required
        maxLength={2000}
        value={text}
        disabled={busy}
        onValueChange={(value) => {
          setText(value);
          save(value);
        }}
      />
      {error && <p role="alert">{error}</p>}
      <div>
        {cancel && (
          <Button
            disabled={busy}
            onClick={() => {
              update(key);
              cancel();
            }}
          >
            Cancel
          </Button>
        )}
        <Button type="submit" loading={busy} disabled={!text.trim()}>
          Comment on GitHub
        </Button>
      </div>
    </form>
  );
}

export function Patch({
  file,
  post,
  comments,
  review,
}: {
  file: ReviewChanges["files"][number];
  post?: Comment;
  comments: Note[];
  review: Pick<Review, "url" | "sha">;
}) {
  const rows = reviewPatch(file);
  const notes = comments.filter(
    (note) => note.path === file.filename && note.sha === review.sha,
  );
  const [active, setActive] = useState<number>();
  const trigger = useRef<HTMLButtonElement>(null);
  if (!rows)
    return (
      <p className="fix-note">
        Full diff unavailable.{" "}
        <a href={review.url + "/files"} target="_blank" rel="noreferrer">
          View files on GitHub
        </a>
      </p>
    );
  return (
    <div className="fix-patch">
      {rows.map((row, index) => {
        if (typeof row === "string")
          return (
            <code key={index} className="fix-hunk">
              {row}
            </code>
          );
        const line = row.now ?? row.was!;
        const side = row.now === undefined ? "LEFT" : "RIGHT";
        const location = { path: file.filename, line, side } as const;
        return (
          <Fragment key={index}>
            <DiffLine row={row} line="fix-line" plain={row.text.length > 1000}>
              {post && (
                <Button
                  shape="square"
                  size="sm"
                  variant="ghost"
                  aria-expanded={active === index}
                  aria-label={`Comment on ${side === "LEFT" ? "old" : "new"} line ${line} in ${file.filename}`}
                  icon={<PlusIcon />}
                  onClick={(e) => {
                    trigger.current = e.currentTarget;
                    setActive(active === index ? undefined : index);
                  }}
                />
              )}
            </DiffLine>
            {notes
              .filter(
                (note) =>
                  note.line === (note.side === "LEFT" ? row.was : row.now) &&
                  !!note.side &&
                  note.line != null,
              )
              .map((note, i) => (
                <Message
                  key={i}
                  index={comments.indexOf(note)}
                  note={note}
                  review={review}
                />
              ))}
            {post && active === index && (
              <Composer
                key={index}
                location={location}
                post={post}
                cancel={() => {
                  setActive(undefined);
                  trigger.current?.focus({ preventScroll: true });
                }}
              />
            )}
          </Fragment>
        );
      })}
    </div>
  );
}

export function FixReview({
  drafts,
  review,
  repository,
  installationId,
  request,
  canWrite,
  target,
  children,
  onInvalid,
}: {
  review: Review;
  repository: string;
  installationId: number;
  request: RequestFn;
  canWrite: boolean;
  target: string;
  children: ReactNode;
  onInvalid: () => void;
  drafts: Drafts;
}) {
  const [tab, select] = useState<Tab>("conversation");
  const [data, setData] = useState<ReviewChanges>();
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);
  const [page, setPage] = useState(1);
  const [version, setVersion] = useState(0);
  const [viewed, setViewed] = useState(new Set<string>());
  const [folds, setFolds] = useState(new Map<string, boolean>());
  const list = useRef<HTMLDivElement>(null);
  const invalidated = useRef(false);
  const loadedPage = useRef(0);
  const invalid = useRef(onInvalid);
  invalid.current = onInvalid;
  useEffect(() => {
    if (!review.checked) {
      setLoading(false);
      return;
    }
    let current = true;
    function refresh() {
      // A file endpoint can stay unavailable even when the pull itself loads.
      if (invalidated.current) return;
      invalidated.current = true;
      invalid.current();
    }
    setLoading(true);
    setError("");
    // Only the first page carries the conversation. Once the later files are
    // here, a refresh reads the first page again and keeps them.
    const wanted = loadedPage.current >= page ? 1 : page;
    void request<ReviewFeed>("/api/reviews/search", "POST", {
      installationId,
      repository,
      number: Number(review.id),
      changes: { sha: review.sha, page: wanted },
    })
      .then((feed) => {
        if (!current) return;
        const item = feed.bugs.find(
          (item) => item.id === review.id && item.sha === review.sha,
        );
        if (!item?.changes || feed.targetBranch !== target) {
          loadedPage.current = 0;
          setData(undefined);
          if (
            feed.stale ||
            feed.closed ||
            !item ||
            feed.targetBranch !== target
          )
            refresh();
          throw new Error("Refresh this review to see the current commit.");
        }
        invalidated.current = false;
        const next = item.changes;
        loadedPage.current = Math.max(loadedPage.current, wanted);
        setData((old) =>
          old && wanted === 1 && old.page > 1
            ? { ...old, thread: next.thread, commits: next.commits }
            : old && wanted > 1
              ? {
                  ...next,
                  thread: old.thread,
                  commits: old.commits,
                  files: [
                    ...old.files.slice(0, (wanted - 1) * 20),
                    ...next.files,
                  ],
                }
              : next,
        );
      })
      .catch((e) => {
        if (!current) return;
        const failure = readFailure(e);
        setError(failure.message);
        if (!transientRead(failure.status)) {
          loadedPage.current = 0;
          setData(undefined);
          refresh();
        }
      })
      .finally(() => {
        if (current) setLoading(false);
      });
    return () => {
      current = false;
    };
  }, [request, repository, installationId, review, page, version, target]);
  const comments = data?.thread?.comments ?? [];
  const post: Comment | undefined = canWrite
    ? async (feedback, requestId, location) => {
        await request("/api/reviews/decision", "POST", {
          installationId,
          repository,
          number: Number(review.id),
          sha: review.sha,
          targetBranch: target,
          action: "comment",
          requestId,
          feedback,
          location,
        });
        setPage(1);
        setVersion((n) => n + 1);
      }
    : undefined;
  const total = review.files ?? data?.files.length;
  const fold = (path: string, open: boolean) =>
    setFolds((old) => new Map(old).set(path, open));
  const counts = {
    conversation:
      data?.thread && (comments.length || !data.thread.incomplete)
        ? String(comments.length) + (data.thread.incomplete ? "+" : "")
        : undefined,
    commits:
      review.commits ??
      (data?.commits && data.commits.length < 100
        ? data.commits.length
        : undefined),
    checks: review.checks?.total,
    files: review.files,
  };
  function jumpTo(note: Note) {
    const file = data?.files.find((file) => file.filename === note.path);
    if (
      !file ||
      note.sha !== review.sha ||
      !note.line ||
      !note.side ||
      !reviewPatch(file)?.some(
        (row) =>
          typeof row !== "string" &&
          (note.side === "LEFT" ? row.was : row.now) === note.line,
      )
    )
      return;
    return () => {
      fold(file.filename, true);
      select("files");
      requestAnimationFrame(() => {
        const target = list.current?.querySelector<HTMLElement>(
          '[data-note="' + comments.indexOf(note) + '"]',
        );
        target?.focus({ preventScroll: true });
        target?.scrollIntoView({ block: "center" });
      });
    };
  }
  return (
    <DraftContext.Provider
      value={{ ...drafts, number: review.id, sha: review.sha, target }}
    >
      {canWrite && (
        <UnsentComments
          drafts={drafts}
          number={review.id}
          current={{ sha: review.sha, target }}
        />
      )}
      <div className="fix-tabs" role="tablist" aria-label="Review sections">
        {sections.map(([key, label, Icon], i) => (
          <Button
            key={key}
            role="tab"
            id={"fix-tab-" + key}
            aria-controls="fix-panel"
            aria-selected={tab === key}
            tabIndex={tab === key ? 0 : -1}
            variant="ghost"
            onClick={() => select(key)}
            onKeyDown={(event) => {
              const index =
                event.key === "ArrowRight"
                  ? (i + 1) % sections.length
                  : event.key === "ArrowLeft"
                    ? (i + sections.length - 1) % sections.length
                    : event.key === "Home"
                      ? 0
                      : event.key === "End"
                        ? sections.length - 1
                        : undefined;
              if (index === undefined) return;
              event.preventDefault();
              select(sections[index]![0]);
              event.currentTarget.parentElement
                ?.querySelectorAll("button")
                [index]?.focus();
            }}
          >
            <Icon />
            {label}
            {counts[key] !== undefined && <span>{counts[key]}</span>}
          </Button>
        ))}
      </div>
      <div
        id="fix-panel"
        role="tabpanel"
        aria-labelledby={"fix-tab-" + tab}
        tabIndex={0}
      >
        {error && (
          <div role="alert">
            {error}{" "}
            <Button
              onClick={() => {
                setVersion((n) => n + 1);
              }}
            >
              Try again
            </Button>{" "}
            <a href={review.url} target="_blank" rel="noreferrer">
              Open on GitHub
            </a>
          </div>
        )}

        {loading && !data && tab !== "checks" && (
          <p role="status">Loading review…</p>
        )}
        {tab === "conversation" && (
          <Conversation review={review} thread={data?.thread} target={target}>
            <PullBody review={review}>{children}</PullBody>
            {data?.thread?.incomplete && (
              <p>
                Some comments are unavailable.{" "}
                <a href={review.url} target="_blank" rel="noreferrer">
                  Read on GitHub
                </a>
              </p>
            )}
            {comments.map((note, i) => (
              <Message
                key={i}
                note={note}
                review={review}
                jump={jumpTo(note)}
              />
            ))}
            {post && <Composer post={post} />}
          </Conversation>
        )}
        {tab === "commits" && data && <Commits review={review} data={data} />}
        {tab === "checks" && <Checks review={review} />}
        {data && tab === "files" && (
          <div className="fix-files" ref={list}>
            <div className="fix-summary">
              <strong>
                {total} {total === 1 ? "file" : "files"} changed
              </strong>
              {review.additions !== undefined &&
                review.deletions !== undefined && (
                  <Counts add={review.additions} del={review.deletions} />
                )}
              <span>
                {viewed.size} of {total} viewed
              </span>
              {!!data.files.length && (
                <NativeSelect
                  aria-label="Jump to file"
                  value=""
                  onChange={(e) => {
                    const path = e.target.value;
                    fold(path, true);
                    const file =
                      list.current?.querySelectorAll<HTMLButtonElement>(
                        ".fix-filename",
                      )[data.files.findIndex((item) => item.filename === path)];
                    requestAnimationFrame(() => {
                      file?.focus({ preventScroll: true });
                      file?.scrollIntoView({ block: "start" });
                    });
                  }}
                >
                  <option value="" disabled>
                    Jump to file
                  </option>
                  {data.files.map((file) => (
                    <option key={file.filename} value={file.filename}>
                      {file.filename}
                    </option>
                  ))}
                </NativeSelect>
              )}
            </div>
            {data.files.map((file, i) => {
              const path = file.filename;
              const open = folds.get(path) ?? i === 0;
              return (
                <section key={path} className="fix-file">
                  <header>
                    <Button
                      className="fix-filename"
                      variant="ghost"
                      aria-expanded={open}
                      onClick={() => fold(path, !open)}
                      icon={<DownIcon />}
                    >
                      <span>
                        {file.previous_filename &&
                          file.previous_filename + " → "}
                        {path.slice(0, path.lastIndexOf("/") + 1)}
                        <strong>{path.slice(path.lastIndexOf("/") + 1)}</strong>
                      </span>
                      <Counts add={file.additions} del={file.deletions} />
                    </Button>
                    <Checkbox
                      label="Viewed"
                      aria-label={"Viewed " + path}
                      checked={viewed.has(path)}
                      onCheckedChange={(checked) => {
                        const next = new Set(viewed);
                        if (checked) next.add(path);
                        else next.delete(path);
                        setViewed(next);
                        fold(path, !checked);
                      }}
                    />
                  </header>
                  {open && (
                    <Patch
                      file={file}
                      review={review}
                      post={post}
                      comments={comments}
                    />
                  )}
                </section>
              );
            })}
            {data.hasMore && (
              <Button disabled={loading} onClick={() => setPage(data.page + 1)}>
                Load more files
              </Button>
            )}
            {data.limited && (
              <p>
                Some files are missing.{" "}
                <a
                  href={review.url + "/files"}
                  target="_blank"
                  rel="noreferrer"
                >
                  View files on GitHub
                </a>
              </p>
            )}
          </div>
        )}
      </div>
    </DraftContext.Provider>
  );
}
