import type { ReactNode } from "react";
import type { ReviewChanges } from "../src/review-changes.ts";
import type { Review } from "../src/reviews.ts";
import { Button } from "./arc/button.tsx";
import { CheckIcon, CommitIcon, OpenIcon } from "./icons.tsx";
import { relativeDate } from "./model.ts";
import { Avatar } from "./personal-menu.tsx";
import { ReviewMarkdown } from "./review-markdown.tsx";
import { SeverityMark } from "./severity-mark.tsx";

export type Note = NonNullable<ReviewChanges["thread"]>["comments"][number];

function reviewLabel(state?: string) {
  switch (state ?? "") {
    case "APPROVED":
      return "Approved";
    case "CHANGES_REQUESTED":
      return "Requested changes";
    case "DISMISSED":
      return "Dismissed";
    default:
      return "Commented";
  }
}

function Time({ at }: { at?: string }) {
  return at ? (
    <time dateTime={at} title={new Date(at).toLocaleString()}>
      {relativeDate(at)}
    </time>
  ) : null;
}

export function Message({
  note,
  review,
  jump,
  index,
}: {
  index?: number;
  note: Note;
  review: Pick<Review, "url" | "sha">;
  jump?: () => void;
}) {
  const label = note.path && note.path + (note.line ? " · L" + note.line : "");
  return (
    <article className="fix-note" data-note={index} tabIndex={-1}>
      <header>
        <Avatar label={note.author} />
        <strong>{note.author}</strong>
        <span data-review={note.state}>{reviewLabel(note.state)}</span>
        {note.sha && note.sha !== review.sha && <span>Earlier commit</span>}
        <Time at={note.at} />
      </header>
      <div>
        {label &&
          index === undefined &&
          (jump ? (
            <Button variant="ghost" size="sm" onClick={jump}>
              {label} <OpenIcon />
            </Button>
          ) : (
            <a href={review.url + "/files"} target="_blank" rel="noreferrer">
              {label} <OpenIcon />
            </a>
          ))}
        {note.body && <ReviewMarkdown>{note.body}</ReviewMarkdown>}
      </div>
    </article>
  );
}

function Sidebar({
  review,
  thread,
  target,
}: {
  review: Review;
  thread: ReviewChanges["thread"];
  target: string;
}) {
  const reviewers = new Map<string, string>();
  for (const note of thread?.comments ?? []) {
    if (
      note.state &&
      note.state !== "COMMENTED" &&
      note.author !== "Deleted user"
    )
      reviewers.set(
        note.author,
        note.sha && note.sha !== review.sha
          ? "Earlier commit"
          : reviewLabel(note.state),
      );
  }
  for (const name of review.reviewers ?? []) reviewers.set(name, "Requested");
  const publication = review.publication!;
  return (
    <aside className="fix-sidebar">
      <section>
        <h2>Reviewers</h2>
        {Array.from(reviewers, ([name, status]) => (
          <div key={name}>
            <Avatar label={name} />
            <strong>{name}</strong>
            <span data-review={status}>{status}</span>
          </div>
        ))}
        {!review.reviewers || thread?.incomplete ? (
          <p>Some reviewers may be missing.</p>
        ) : (
          thread && !reviewers.size && <p>No reviewers</p>
        )}
      </section>
      <section>
        <h2>Merge status</h2>
        {review.checksPassed ? (
          <div>
            <CheckIcon />
            All checks passed
          </div>
        ) : (
          <p>
            {review.checksPassed === false
              ? "Checks haven’t passed"
              : "Checks unavailable"}
          </p>
        )}
        {review.conflicts === false && (
          <div>
            <CheckIcon />
            No conflicts with {target}
          </div>
        )}
      </section>
      <section>
        <h2>Linked finding</h2>
        <a href={"#finding/" + publication.findingId}>
          View finding <OpenIcon />
        </a>
        <div>
          {publication.project}
          {publication.severity && (
            <SeverityMark level={publication.severity} />
          )}
        </div>
      </section>
    </aside>
  );
}

export function Conversation({
  review,
  thread,
  target,
  children,
}: {
  review: Review;
  thread: ReviewChanges["thread"];
  target: string;
  children: ReactNode;
}) {
  return (
    <section className="fix-conversation" aria-label="Conversation">
      <div className="fix-timeline">{children}</div>
      <Sidebar review={review} thread={thread} target={target} />
    </section>
  );
}

export function PullBody({
  review,
  children,
}: {
  review: Review;
  children: ReactNode;
}) {
  const description = review.description || review.evidence?.summary;
  return (
    <article className="fix-note">
      <header>
        <Avatar label={review.author ?? "?"} />
        <strong>{review.author}</strong> opened this pull request{" "}
        <Time at={review.createdAt} />
      </header>
      <div>
        {description ? (
          <ReviewMarkdown>{description}</ReviewMarkdown>
        ) : (
          !children && <p>No description provided.</p>
        )}
        {children}
      </div>
    </article>
  );
}

export function Commits({
  review,
  data,
}: {
  review: Review;
  data: ReviewChanges;
}) {
  const items = data.commits;
  return (
    <section className="fix-rows" aria-label="Commits">
      {items?.map((item) => (
        <div key={item.sha}>
          <CommitIcon />
          <div>
            <strong>{item.title}</strong>
            <p>
              {item.author} <Time at={item.at} />
            </p>
          </div>
          <a
            target="_blank"
            rel="noreferrer"
            href={review.url + "/commits/" + item.sha}
          >
            <code>{item.sha.slice(0, 7)}</code>
          </a>
        </div>
      ))}
      {!items ||
      (review.commits !== undefined
        ? review.commits !== items.length
        : items.length === 100) ? (
        <p>
          {items ? "Some commits are missing." : "Commits unavailable."}{" "}
          <a href={review.url + "/commits"} target="_blank" rel="noreferrer">
            View commits on GitHub
          </a>
        </p>
      ) : (
        !items.length && <p>No commits</p>
      )}
    </section>
  );
}

export function Checks({ review }: { review: Review }) {
  const checks = review.checks;
  return (
    <section className="fix-rows" aria-label="Checks">
      {checks?.items.map(({ name, state }, i) => (
        <div key={i}>
          {state === "success" && <CheckIcon className="fix-success" />}
          <strong>{name}</strong>
          <span>
            {state.charAt(0).toUpperCase() +
              state.slice(1).replaceAll("_", " ")}
          </span>
        </div>
      ))}
      {!checks || checks.items.length !== checks.total ? (
        <p>
          {checks ? "Some checks are missing." : "Checks unavailable."}{" "}
          <a href={review.url + "/checks"} target="_blank" rel="noreferrer">
            View checks on GitHub
          </a>
        </p>
      ) : (
        !checks.total && <p>No checks reported</p>
      )}
    </section>
  );
}
