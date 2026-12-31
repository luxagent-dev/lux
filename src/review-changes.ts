import * as z from "zod";
import { ensure } from "./domain.ts";
import { gh, type GithubRequest } from "./github-deployments.ts";
import type { reviewDecisionSchema } from "./review-inputs.ts";

const file = z.object({
  filename: z.string(),
  previous_filename: z.string().optional(),
  status: z.string(),
  additions: z.number().int().nonnegative(),
  deletions: z.number().int().nonnegative(),
  patch: z.string().optional(),
});
const entry = z.object({
  user: gh.user.nullable(),
  body: z.string().nullish(),
  created_at: z.string().optional(),
  submitted_at: z.string().nullish(),
  commit_id: z.string().nullish(),
  state: z.string().optional(),
  path: z.string().optional(),
  line: z.number().nullish(),
  side: z.enum(["LEFT", "RIGHT"]).optional(),
});

async function discussion(api: GithubRequest, root: string, number: number) {
  const results = await Promise.allSettled(
    [
      `issues/${number}/comments`,
      `pulls/${number}/comments`,
      `pulls/${number}/reviews`,
    ].map(async (path) =>
      z.array(entry).parse(await api(`${root}/${path}?per_page=100`)),
    ),
  );
  const notes = results.flatMap((result) =>
    result.status === "fulfilled" ? result.value : [],
  );
  let remaining = 100_000;
  let incomplete = results.some(
    (result) => result.status === "rejected" || result.value.length >= 100,
  );
  const comments = notes
    .filter((note) => note.state !== "PENDING" && (note.body || note.state))
    .flatMap((note) => {
      const text = (note.body ?? "").replace(
        /\n*<!-- lux-review:[a-f0-9]{64} -->$/,
        "",
      );
      if (note.state === "COMMENTED" && !text.trim()) return [];
      const body = text.slice(0, remaining);
      remaining -= body.length;
      if (body.length < text.length) incomplete = true;
      return {
        author: note.user?.login ?? "Deleted user",
        body,
        at: note.submitted_at ?? note.created_at ?? "",
        state: note.state,
        path: note.path,
        line: note.line,
        side: note.side,
        sha: note.commit_id,
      };
    })
    .sort((a, b) => a.at.localeCompare(b.at));
  return { comments, incomplete };
}

const commits = z
  .array(
    z.object({
      sha: z.string().regex(/^[a-f0-9]{40}$/),
      author: gh.user.nullable(),
      commit: z.object({
        message: z.string(),
        author: z.object({ name: z.string(), date: z.string() }).nullable(),
      }),
    }),
  )
  .max(100);

async function readCommits(api: GithubRequest, pull: string) {
  const result = commits.parse(await api(pull + "/commits?per_page=100"));
  return result.map(({ sha, author, commit }) => ({
    sha,
    title: commit.message.split("\n", 1)[0]!.slice(0, 500),
    author: author?.login ?? commit.author?.name,
    at: commit.author?.date,
  }));
}

type Pull = z.infer<typeof gh.pull>;
export async function readChanges(
  api: GithubRequest,
  root: string,
  pr: Pull,
  page: number,
) {
  const pull = `${root}/pulls/${pr.number}`;
  const size = 20;
  const [files, thread, history] = await Promise.all([
    api(`${pull}/files?per_page=${size}&page=${page}`).then((value) =>
      z.array(file).max(size).parse(value),
    ),
    page === 1 ? discussion(api, root, pr.number) : undefined,
    page === 1 ? readCommits(api, pull).catch(() => undefined) : undefined,
  ]);
  // The files endpoint follows the live pull, not a commit. Discard a page
  // that could have come from a different head or target during the read.
  const after = gh.pull.parse(await api(pull));
  ensure(
    after.state === "open" &&
      after.id === pr.id &&
      after.number === pr.number &&
      after.head.sha === pr.head.sha &&
      after.base.ref === pr.base.ref &&
      after.base.repo.full_name === pr.base.repo.full_name,
    "The pull request changed. Refresh the review.",
    409,
  );
  const end = (page - 1) * size + files.length;
  const more =
    pr.changed_files === undefined
      ? files.length === size
      : end < pr.changed_files;
  const limited = more && (page >= 150 || files.length < size);
  return {
    page,
    hasMore: more && !limited,
    limited,
    thread,
    commits: history,
    files: files.map(({ patch, ...info }) => ({
      ...info,
      patch:
        patch && patch.length <= 64_000 && patch.split("\n").length <= 1200
          ? patch
          : undefined,
    })),
  };
}
export type ReviewChanges = Awaited<ReturnType<typeof readChanges>>;

export async function postReview(
  api: GithubRequest,
  root: string,
  pr: Pull,
  input: z.infer<typeof reviewDecisionSchema>,
  marker: string,
) {
  const approve = input.action === "approve";
  const changes = input.action === "request_changes";
  const event = approve ? "APPROVE" : changes ? "REQUEST_CHANGES" : "COMMENT";
  const expected = approve
    ? "APPROVED"
    : changes
      ? "CHANGES_REQUESTED"
      : "COMMENTED";
  const path = `${root}/pulls/${pr.number}/${input.location ? "comments" : "reviews"}`;
  const [user, notes] = await Promise.all([
    api("/user").then((value) => gh.user.parse(value)),
    api(path + "?per_page=100").then((value) => z.array(entry).parse(value)),
  ]);
  ensure(
    event === "COMMENT" ||
      (!pr.draft && user.login.toLowerCase() !== pr.user.login.toLowerCase()),
    "Only another author’s open, non-draft pull request can receive this review.",
    409,
  );
  const body = approve ? marker : `${input.feedback}\n\n${marker}`;
  const existing = notes.find(
    (note) => note.user?.login === user.login && note.body?.includes(marker),
  );
  if (existing) {
    ensure(
      existing.body === body &&
        existing.commit_id === input.sha &&
        existing.path === input.location?.path &&
        existing.line === input.location?.line &&
        existing.side === input.location?.side &&
        (input.location || existing.state === expected),
      "This request ID was used for a different review.",
      409,
    );
  } else {
    ensure(notes.length < 100, "Continue this long discussion on GitHub.", 409);
    const saved = entry.parse(
      await api(path, "POST", {
        body,
        commit_id: input.sha,
        ...(input.location ?? { event }),
      }),
    );
    ensure(
      saved.commit_id === input.sha &&
        (input.location || saved.state === expected),
      "Check the review on GitHub before trying again.",
      409,
    );
  }
  return {
    message: approve
      ? `Approved pull request #${pr.number}.`
      : changes
        ? `Requested changes on pull request #${pr.number}.`
        : "Comment posted.",
  };
}
