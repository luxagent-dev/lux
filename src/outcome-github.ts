import * as z from "zod";
import type { PostgresStore } from "./postgres.ts";
import { githubIssueRepositorySchema } from "./github-issue-inputs.ts";

const id = z.number().int().positive();
const sha = z.string().regex(/^[a-f0-9]{40}$/);
const time = z.iso.datetime({ offset: true });
const notification = z.object({
  repository: z.object({
    full_name: githubIssueRepositorySchema,
    private: z.literal(false),
  }),
  pull_request: z.object({ id, number: id, updated_at: time }),
});

// The route verifies the signature first. A notification can only wake a
// known public pull. A delayed or duplicate delivery cannot rewrite history.
export async function notifyPull(store: PostgresStore, payload: unknown) {
  const parsed = notification.safeParse(payload);
  if (!parsed.success) return;
  const { repository, pull_request: pull } = parsed.data;
  await store.query(
    `UPDATE lux_outcome_pulls SET notified_at=$4,history_due=false,due_at=least(due_at,now()),lease=NULL
   WHERE repository=$1 AND number=$2 AND github_id=$3
     AND (notified_at IS NULL OR notified_at<$4)
     AND (updated_at IS NULL OR updated_at<=$4)`,
    [repository.full_name.toLowerCase(), pull.number, pull.id, pull.updated_at],
  );
}

export const publicPull = z.object({
  id,
  number: id,
  state: z.enum(["open", "closed"]),
  created_at: time,
  updated_at: time,
  closed_at: time.nullable(),
  merged_at: time.nullable(),
  merge_commit_sha: sha.nullable(),
  head: z.object({ sha }),
  base: z.object({
    repo: z.object({
      full_name: githubIssueRepositorySchema,
      private: z.literal(false),
    }),
  }),
});

const event = z.object({ event: z.string() });
const transition = z.object({
  event: z.enum([
    "closed",
    "reopened",
    "merged",
    "head_ref_force_pushed",
    "review_dismissed",
  ]),
  id,
  created_at: time,
  commit_id: sha.nullish(),
});
const commit = z.object({ sha, committer: z.object({ date: time }).nullish() });
const review = z.object({
  id,
  state: z.string().toLowerCase(),
  submitted_at: time.nullish(),
  commit_id: sha.nullish(),
});
type Decision = {
  kind: string;
  evidence: string;
  occurred_at?: string | null;
  revision?: string | null;
};

// Never serialize a GitHub object. Timeline comments, names, commit messages,
// file changes and review bodies have no place in the ledger.
export function timeline(input: unknown) {
  const decisions: Decision[] = [];
  for (const raw of z.array(z.unknown()).max(100).parse(input)) {
    const type = event.parse(raw).event;
    if (type === "reviewed") {
      const r = review.parse(raw);
      if (
        ["approved", "changes_requested", "commented", "dismissed"].includes(
          r.state,
        )
      )
        decisions.push({
          kind: r.state,
          evidence: "review:" + r.id,
          occurred_at: r.submitted_at,
          revision: r.commit_id,
        });
    } else if (type === "committed") {
      const c = commit.parse(raw);
      decisions.push({
        kind: type,
        evidence: "commit:" + c.sha,
        revision: c.sha,
        occurred_at: c.committer?.date,
      });
    } else if (transition.shape.event.safeParse(type).success) {
      const e = transition.parse(raw);
      decisions.push({
        kind: type === "review_dismissed" ? "dismissed" : type,
        evidence: "event:" + e.id,
        occurred_at: e.created_at,
        revision: e.commit_id,
      });
    }
  }
  return decisions;
}
