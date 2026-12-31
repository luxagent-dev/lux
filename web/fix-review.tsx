import { Fragment, useEffect, useRef, useState, type ReactNode } from "react";
import { Counts, DiffLine } from "../app/homepage/diff-line.tsx";
import type { ReviewChanges } from "../src/review-changes.ts";
import { reviewPatch } from "../src/review-patch.ts";
import type { Review, ReviewFeed } from "../src/reviews.ts";
import { Button } from "./arc/button.tsx";
import { InputArea } from "./arc/field.tsx";
import { ArrowRightIcon, DownIcon, PlusIcon } from "./icons.tsx";
import type { RequestFn } from "./model.ts";
import { ReviewMarkdown } from "./review-markdown.tsx";
import { FilterTabs, NativeSelect } from "./ui.tsx";
import { Checkbox } from "./uiarc/checkbox/checkbox";

type Note = NonNullable<ReviewChanges["thread"]>["comments"][number];
type Location = { path: string; line: number; side: "LEFT" | "RIGHT" };
type Comment = (
  text: string,
  requestId: string,
  location?: Location,
) => Promise<void>;
type Tab = "evidence" | "code" | "discussion";

function Message({ note, sha }: { note: Note; sha: string }) {
  const status =
    note.state === "APPROVED"
      ? "Approved"
      : note.state === "CHANGES_REQUESTED"
        ? "Requested changes"
        : note.state === "DISMISSED"
          ? "Dismissed"
          : "";
  return (
    <article className="fix-note">
      <div>
        <strong>@{note.author}</strong> {status}{" "}
        {note.path && (
          <code>
            {note.path}
            {note.line && ` · ${note.line}`}
          </code>
        )}
        {note.sha && note.sha !== sha && " Earlier commit"}
        {note.at && (
          <time dateTime={note.at}>{new Date(note.at).toLocaleString()}</time>
        )}
      </div>
      {note.body && <ReviewMarkdown>{note.body}</ReviewMarkdown>}
    </article>
  );
}

function Composer({
  post,
  location,
  cancel,
}: {
  post: Comment;
  location?: Location;
  cancel?: () => void;
}) {
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const receipt = useRef("");
  return (
    <form
      className="fix-compose"
      onSubmit={async (event) => {
        event.preventDefault();
        if (busy || !text.trim()) return;
        setBusy(true);
        setError("");
        try {
          receipt.current ||= crypto.randomUUID();
          await post(text.trim(), receipt.current, location);
          receipt.current = "";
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
        placeholder="Mention someone with @username"
        required
        maxLength={2000}
        value={text}
        disabled={busy}
        onValueChange={(value) => {
          setText(value);
          receipt.current = "";
        }}
      />
      {error && <p role="alert">{error}</p>}
      <div>
        {cancel && (
          <Button disabled={busy} onClick={cancel}>
            Cancel
          </Button>
        )}
        <Button type="submit" loading={busy} disabled={!text.trim()}>
          Post comment
        </Button>
      </div>
    </form>
  );
}

function Patch({
  file,
  post,
  notes,
  review,
}: {
  file: ReviewChanges["files"][number];
  post?: Comment;
  notes: Note[];
  review: Review;
}) {
  const rows = reviewPatch(file);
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
              .filter((note) => note.line === line && note.side === side)
              .map((note, i) => (
                <Message key={i} note={note} sha={review.sha} />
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
}) {
  const [tab, select] = useState<Tab>(review.evidence ? "evidence" : "code");
  const [data, setData] = useState<ReviewChanges>();
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);
  const [page, setPage] = useState(1);
  const [version, setVersion] = useState(0);
  const [viewed, setViewed] = useState(new Set<string>());
  const [folds, setFolds] = useState(new Map<string, boolean>());
  const list = useRef<HTMLDivElement>(null);
  const invalid = useRef(onInvalid);
  invalid.current = onInvalid;
  const active = !review.evidence && tab === "evidence" ? "code" : tab;
  const reading = active !== "evidence";
  useEffect(() => {
    if (!reading) return;
    let current = true;
    setLoading(true);
    setError("");
    void request<ReviewFeed>("/api/reviews/search", "POST", {
      installationId,
      repository,
      number: Number(review.id),
      changes: { sha: review.sha, page },
    })
      .then((feed) => {
        if (!current) return;
        const item = feed.bugs.find(
          (item) => item.id === review.id && item.sha === review.sha,
        );
        if (!item?.changes || feed.targetBranch !== target) {
          setData(undefined);
          if (
            feed.stale ||
            feed.closed ||
            !item ||
            feed.targetBranch !== target
          )
            invalid.current();
          throw new Error("Refresh this review to see the current commit.");
        }
        const next = item.changes;
        setData((old) =>
          old && page === 1 && old.page > 1
            ? { ...old, thread: next.thread }
            : old && page > 1
              ? {
                  ...next,
                  thread: old.thread,
                  files: [
                    ...old.files.slice(0, (page - 1) * 20),
                    ...next.files,
                  ],
                }
              : next,
        );
      })
      .catch((e) => {
        if (!current) return;
        setData(undefined);
        setError((e as Error).message);
      })
      .finally(() => {
        if (current) setLoading(false);
      });
    return () => {
      current = false;
    };
  }, [
    request,
    reading,
    repository,
    installationId,
    review,
    page,
    version,
    target,
  ]);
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
  return (
    <>
      <div className="fix-tabs">
        <FilterTabs<Tab>
          label="Review sections"
          value={active}
          onChange={select}
          options={[
            ...(review.evidence ? [["evidence", "Evidence"] as const] : []),
            [
              "code",
              <>
                Code changes
                {review.files !== undefined && <span>({review.files})</span>}
              </>,
            ],
            [
              "discussion",
              <>
                Discussion
                {data?.thread && (
                  <span>
                    ({comments.length}
                    {data.thread.incomplete ? "+" : ""})
                  </span>
                )}
              </>,
            ],
          ]}
        />
        {review.branch && (
          <span>
            <code>{review.branch}</code>
            <ArrowRightIcon aria-label="into" />
            <code>{target}</code>
          </span>
        )}
      </div>
      {active === "evidence" ? (
        children
      ) : (
        <>
          {error && (
            <div role="alert">
              {error}{" "}
              <Button
                onClick={() => {
                  setPage(1);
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
          {loading && <p role="status">Loading changes…</p>}
          {data && active === "discussion" && (
            <section className="fix-discussion" aria-label="Discussion">
              {data.thread?.incomplete && (
                <p>
                  Some comments are unavailable.{" "}
                  <a href={review.url} target="_blank" rel="noreferrer">
                    Read on GitHub
                  </a>
                </p>
              )}
              {!comments.length && !data.thread?.incomplete && (
                <p>No comments yet.</p>
              )}
              {comments.map((note, i) => (
                <Message key={i} note={note} sha={review.sha} />
              ))}
              {post && <Composer post={post} />}
            </section>
          )}
          {data && active === "code" && (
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
                        )[
                          data.files.findIndex((item) => item.filename === path)
                        ];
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
                          <strong>
                            {path.slice(path.lastIndexOf("/") + 1)}
                          </strong>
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
                        notes={comments.filter(
                          (note) =>
                            note.path === path && note.sha === review.sha,
                        )}
                      />
                    )}
                  </section>
                );
              })}
              {data.hasMore && (
                <Button
                  disabled={loading}
                  onClick={() => setPage(data.page + 1)}
                >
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
        </>
      )}
    </>
  );
}
