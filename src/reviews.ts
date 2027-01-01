import { createHash } from "node:crypto";
import {
  readChanges,
  postReview,
  type ReviewChanges,
} from "./review-changes.ts";
import { checkBlocker } from "./review-checks.ts";
import { verifyMergedPull } from "./fix-request.ts";
import {
  reviewPublications,
  matchesPublication,
  type PublishedPull,
  type ReviewContext,
} from "./review-publications.ts";
import { oldestReviewFirst } from "./review-order.ts";
import * as z from "zod";
import { expiredReview } from "./expired-reviews.ts";
import { ensure } from "./domain.ts";
import {
  gh,
  githubClient,
  userAccessToken,
  installationHasRepository,
} from "./github-deployments.ts";
import type { PostgresStore } from "./postgres.ts";
import type { GithubRequest } from "./github-deployments.ts";
import {
  reviewDecisionSchema,
  reviewSearchSchema,
  reviewRepositorySchema,
} from "./review-inputs.ts";
const https = z
  .string()
  .max(2000)
  .refine((value) => {
    try {
      const u = new URL(value);
      return u.protocol === "https:" && !u.username && !u.password;
    } catch {
      return false;
    }
  });
const box = z
  .object({
    x: z.number().min(0),
    y: z.number().min(0),
    width: z.number().positive(),
    height: z.number().positive(),
  })
  .refine((b) => b.x + b.width <= 100 && b.y + b.height <= 100);
const evidenceSchema = z.object({
  commit: z.string(),
  kind: z.enum(["image", "video"]).default("video"),
  before: https,
  after: https,
  summary: z.string().max(6000).default(""),
  steps: z.array(z.string().max(6000)).max(8).default([]),
  focus: z.object({ before: box, after: box }).optional(),
  moments: z
    .array(
      z.object({
        time: z.number().min(0).max(86400),
        label: z.string().trim().min(1).max(80),
      }),
    )
    .max(8)
    .optional(),
  examples: z
    .array(
      z.object({
        kind: z.enum(["image", "video"]),
        src: https,
        description: z.string().trim().min(1).max(6000),
      }),
    )
    .min(1)
    .max(8)
    .optional(),
});
export function reviewEvidence(body: string | undefined, sha: string) {
  try {
    const value = evidenceSchema.parse(
      JSON.parse(body?.match(/```patch-review\s*\n([\s\S]*?)\n```/)?.[1] || ""),
    );
    return value.commit === sha ? value : null;
  } catch {
    return null;
  }
}
// Conversation already has a commit-bound comparison. ReviewMarkdown
// supports lists but not GitHub tables or collapsible sections.
export function reviewDescription(body: string | null | undefined) {
  if (body == null) return;
  const prose = body
    .split("<!-- lux-details -->", 1)[0]!
    .replace(
      /<!-- lux-comparison -->[\s\S]*?(?:<!-- \/lux-comparison -->|$)/,
      "",
    )
    .replace(/<!--[\s\S]*?(?:-->|$)/g, "")
    .split(/^## Evidence\s*$|^```patch-review/m, 1)[0]!
    .trim();
  if (!body.includes("<!-- lux-comparison -->")) return prose;
  return prose
    .replace(/^\| Check \| Result \|\r?\n\| --- \| --- \|\r?\n/m, "")
    .replace(/^\| ([^|\r\n]+) \| (Passed|Failed) \|$/gm, "- $1 — $2")
    .replace(/(\r?\n){3,}/g, "\n\n");
}
export type ReviewEvidence = NonNullable<ReturnType<typeof reviewEvidence>>;
export type Review = {
  id: string;
  title: string;
  sha: string;
  createdAt?: string;
  url: string;
  draft: boolean;
  mergeBlocker?: string;
  mergeIssue?: "checks_failed" | "checks_running" | "conflicts";
  checked?: boolean;
  canWrite?: boolean;
  canApprove?: boolean;
  mergeReady?: boolean;
  checksPassed?: boolean;
  checks?: { total: number; items: { name: string; state: string }[] };
  description?: string;
  commits?: number;
  reviewers?: string[];
  conflicts?: boolean;
  branch?: string;
  files?: number;
  additions?: number;
  deletions?: number;
  changes?: ReviewChanges;
  author?: string;
  publication?: Partial<ReviewContext> & {
    findingId: string;
    current: boolean;
  };
  evidence: ReviewEvidence | null;
};
export type ReviewFeed = {
  repository: string;
  targetBranch: string;
  bugs: Review[];
  hasMore: boolean;
  stale?: { id: string; draft: boolean; findingId: string; message: string };
  closed?: { id: string; merged: boolean; findingId: string };
  // The link is present only once GitHub confirms the pull request.
  expired?: { id: string; url?: string };
};
// Repositories this process recently confirmed in an installation. Media
// files and range requests reuse a check made in the last minute.
const permittedRepositories = new Map<string, number>();
const permittedFor = 60_000;
export async function reviewGithub(
  store: PostgresStore,
  raw: unknown,
  options: { reuseCheck?: boolean } = {},
) {
  const input = reviewRepositorySchema.parse(raw);
  const token = await userAccessToken(store, input.installationId);
  const key = `${store.owner}:${input.installationId}:${input.repository.toLowerCase()}`;
  const checked = permittedRepositories.get(key);
  const permitted =
    (options.reuseCheck === true &&
      checked !== undefined &&
      Date.now() - checked < permittedFor) ||
    (await installationHasRepository(
      token,
      input.installationId,
      input.repository,
    ));
  ensure(permitted, "Choose a repository from this GitHub installation.", 403);
  if (permittedRepositories.size >= 1000) permittedRepositories.clear();
  permittedRepositories.set(
    key,
    checked && options.reuseCheck ? checked : Date.now(),
  );
  const api = githubClient(token);
  return { api, token };
}
async function readChecks(
  api: GithubRequest,
  root: string,
  input: { sha: string },
) {
  const [checks, status] = await Promise.all([
    api(`${root}/commits/${input.sha}/check-runs?per_page=100`).then((value) =>
      gh.checkRuns.parse(value),
    ),
    api(`${root}/commits/${input.sha}/status?per_page=100`).then((value) =>
      gh.status.parse(value),
    ),
  ]);
  const passed =
    checks.total_count === checks.check_runs.length &&
    checks.total_count <= 100 &&
    status.total_count <= 100 &&
    (checks.check_runs.some(
      (c) => c.status === "completed" && c.conclusion === "success",
    ) ||
      (status.total_count > 0 && status.state === "success")) &&
    checks.check_runs.every(
      (c) =>
        c.status === "completed" &&
        ["success", "neutral", "skipped"].includes(c.conclusion ?? ""),
    ) &&
    (!status.total_count || status.state === "success");
  return {
    passed,
    blocker: passed ? undefined : checkBlocker(checks, status),
    total: checks.total_count + status.total_count,
    items: [
      ...checks.check_runs.flatMap((run) =>
        run.name
          ? [
              {
                name: run.name,
                state:
                  run.status === "completed"
                    ? (run.conclusion ?? "unknown")
                    : run.status,
              },
            ]
          : [],
      ),
      ...(status.statuses ?? []).map(({ context, state }) => ({
        name: context,
        state,
      })),
    ],
  };
}

async function passingChecks(
  api: GithubRequest,
  root: string,
  input: { sha: string },
) {
  return (await readChecks(api, root, input)).passed;
}

function mergeAllowed(pr: z.infer<typeof gh.pull>) {
  return pr.mergeable === true && pr.mergeable_state === "clean";
}

const expiredFeed = (
  input: { repository: string; number?: number },
  url?: string,
): ReviewFeed => ({
  repository: input.repository,
  targetBranch: "",
  bugs: [],
  hasMore: false,
  expired: { id: String(input.number), ...(url && { url }) },
});

// Someone who can't open the pull request still learns that its review expired
// in their own workspace, without a link. A merged fix waits for no review.
export async function searchReviews(
  store: PostgresStore,
  input: z.infer<typeof reviewSearchSchema>,
) {
  try {
    const { api } = await reviewGithub(store, {
      installationId: input.installationId,
      repository: input.repository,
    });
    return await listReviews(api, input, store);
  } catch (error) {
    if (
      input.number &&
      (await expiredReview(store, input.repository, input.number))?.merged ===
        false
    ) {
      const [record] = (
        await reviewPublications(store, input.repository, [input.number])
      ).values();
      if (!record) return expiredFeed(input);
    }
    throw error;
  }
}

export async function listReviews(
  api: GithubRequest,
  raw: unknown,
  store?: PostgresStore,
): Promise<ReviewFeed> {
  const input = reviewSearchSchema.parse(raw),
    root = `/repos/${input.repository}`;
  // A direct link needs the pull request too. List responses omit
  // mergeability, line totals and changed file counts. A failure counts only
  // where the answer is used.
  const direct = input.number
    ? api(`${root}/pulls/${input.number}`).then((value) => gh.pull.parse(value))
    : undefined;
  direct?.catch(() => {});
  const repo = gh.repository.parse(await api(root));
  const pulls = gh.pulls.parse(
    await api(
      `${root}/pulls?state=open&base=${encodeURIComponent(repo.default_branch)}&sort=created&direction=asc&per_page=100&page=${input.page}`,
    ),
  );
  const hasMore = pulls.length === 100;
  if (direct && !pulls.some((pr) => pr.number === input.number)) {
    const pr = await direct;
    ensure(
      (pr.state === "open" || (store && pr.state === "closed")) &&
        pr.base.ref === repo.default_branch &&
        pr.base.repo.full_name.toLowerCase() === input.repository.toLowerCase(),
      "This pull request is not in this review queue.",
      404,
    );
    pulls.unshift(pr);
  }
  const publications =
    store &&
    (await reviewPublications(
      store,
      input.repository,
      pulls.map((p) => p.number),
    ));
  const requested = pulls.find((pr) => pr.number === input.number);
  const record = requested && publications?.get(requested.number);
  if (
    record &&
    requested?.state === "closed" &&
    matchesPublication(record, requested)
  ) {
    return {
      repository: input.repository,
      targetBranch: repo.default_branch,
      bugs: [],
      hasMore: false,
      closed: {
        id: String(requested.number),
        merged: !!requested.merged,
        findingId: record.finding_id,
      },
    };
  }
  if (store && requested && !record) {
    const expired = await expiredReview(
      store,
      input.repository,
      requested.number,
    );
    if (expired) {
      const confirmed =
        requested.head.ref === expired.branch &&
        requested.base.repo.full_name.toLowerCase() ===
          input.repository.toLowerCase();
      // It no longer waits for a review, so its status matters, not the expiry.
      if (confirmed && requested.state === "closed")
        return {
          repository: input.repository,
          targetBranch: repo.default_branch,
          bugs: [],
          hasMore: false,
          closed: {
            id: String(requested.number),
            merged: !!requested.merged,
            findingId: expired.findingId,
          },
        };
      return expiredFeed(input, confirmed ? requested.html_url : undefined);
    }
  }
  const eligible = publications
    ? pulls.filter(
        (pr) =>
          pr.state === "open" &&
          pr.base.ref === repo.default_branch &&
          pr.base.repo.full_name.toLowerCase() ===
            input.repository.toLowerCase() &&
          matchesPublication(publications.get(pr.number), pr),
      )
    : pulls;
  // A direct lookup can identify the published PR after a push. Never
  // attach the old comparison or admit it to the queue as a result.
  if (
    record &&
    requested &&
    eligible.includes(requested) &&
    record.commit_sha !== requested.head.sha
  ) {
    return {
      repository: input.repository,
      targetBranch: repo.default_branch,
      bugs: [],
      hasMore: false,
      stale: {
        id: String(requested.number),
        draft: Boolean(requested.draft),
        findingId: record.finding_id,
        message: "The commit changed since Lux published this fix.",
      },
    };
  }
  if (publications && input.number)
    ensure(
      eligible.some((pr) => pr.number === input.number),
      "This pull request is not in this review queue.",
      404,
    );
  let detail: Partial<Review> = {};
  if (record && requested && direct) {
    const pr = await direct;
    ensure(
      matchesPublication(record, pr) &&
        pr.state === "open" &&
        pr.base.ref === repo.default_branch &&
        pr.base.repo.full_name.toLowerCase() ===
          input.repository.toLowerCase() &&
        pr.head.sha === record.commit_sha &&
        (!input.changes || input.changes.sha === pr.head.sha),
      "This pull request changed. Refresh the review.",
      409,
    );
    Object.assign(requested, pr);
    const canWrite =
      !!repo.permissions?.push && !repo.archived && !repo.disabled;
    const [checks, login, changes] = await Promise.all([
      readChecks(api, root, pr.head).catch(() => undefined),
      canWrite && !pr.draft
        ? api("/user")
            .then((value) => gh.user.parse(value).login)
            .catch(() => undefined)
        : undefined,
      input.changes
        ? readChanges(api, root, pr, input.changes.page)
        : undefined,
    ]);
    const checksPassed = checks?.passed;
    let mergeBlocker: string | undefined;
    let mergeIssue: Review["mergeIssue"];
    if (repo.archived) mergeBlocker = "This repository is archived.";
    else if (repo.disabled) mergeBlocker = "GitHub disabled this repository.";
    else if (!canWrite) mergeBlocker = "GitHub write access is required.";
    else if (!reviewEvidence(pr.body ?? undefined, pr.head.sha))
      mergeBlocker = "No comparison for this commit.";
    else if (!pr.draft) {
      if (repo.allow_squash_merge === undefined)
        mergeBlocker =
          "GitHub hasn’t confirmed whether squash merges are allowed.";
      else if (!repo.allow_squash_merge)
        mergeBlocker = "Squash merges are disabled. Merge on GitHub.";
      else if (pr.mergeable === false) {
        mergeIssue = "conflicts";
        mergeBlocker = "Resolve conflicts on GitHub.";
      } else if (!checksPassed) {
        mergeIssue = checks?.blocker?.mergeIssue;
        mergeBlocker =
          checks?.blocker?.mergeBlocker ?? "GitHub checks are unavailable.";
      } else if (!mergeAllowed(pr)) {
        if (pr.mergeable_state === "behind")
          mergeBlocker = "This branch is behind the target branch.";
        else if (pr.mergeable_state === "blocked")
          mergeBlocker = "GitHub’s branch rules prevent this merge.";
        else
          mergeBlocker =
            "GitHub hasn’t confirmed whether this branch can merge.";
      }
    }
    detail = {
      checked: true,
      canWrite,
      canApprove:
        !!login && login.toLowerCase() !== pr.user.login.toLowerCase(),
      mergeBlocker,
      mergeIssue,
      mergeReady: !pr.draft && !mergeBlocker,
      checksPassed,
      checks: checks && { total: checks.total, items: checks.items },
      description: reviewDescription(pr.body),
      commits: pr.commits,
      reviewers: pr.requested_reviewers && [
        ...pr.requested_reviewers.map(({ login }) => login),
        ...(pr.requested_teams ?? []).map(({ slug }) => "@" + slug),
      ],
      conflicts: pr.mergeable == null ? undefined : !pr.mergeable,
      branch: pr.head.ref,
      files: pr.changed_files,
      additions: pr.additions,
      deletions: pr.deletions,
      changes,
    };
  }
  return {
    repository: input.repository,
    targetBranch: repo.default_branch,
    hasMore,
    bugs: eligible
      .filter(
        (pr) =>
          !publications ||
          publications.get(pr.number)?.commit_sha === pr.head.sha,
      )
      .map((pr) => ({
        id: String(pr.number),
        title: pr.title,
        sha: pr.head.sha,
        createdAt: pr.created_at,
        url: `https://github.com/${input.repository}/pull/${pr.number}`,
        draft: Boolean(pr.draft),
        ...(record && requested === pr && detail),
        author: pr.user.login,
        ...(publications && {
          publication: {
            findingId: publications.get(pr.number)!.finding_id,
            project: publications.get(pr.number)!.project,
            severity: publications.get(pr.number)!.severity,
            current: publications.get(pr.number)!.commit_sha === pr.head.sha,
          },
        }),
        evidence: reviewEvidence(pr.body ?? undefined, pr.head.sha),
      }))
      .filter((pr: Review) => pr.publication || pr.evidence !== null)
      .sort(oldestReviewFirst),
  };
}
export async function decideReview(
  api: GithubRequest,
  raw: unknown,
  store?: PostgresStore,
) {
  const input = reviewDecisionSchema.parse(raw);
  const { message, merged } = store
    ? await store.withLock(`review:${input.repository}:${input.number}`, () =>
        applyReviewDecision(api, input, store),
      )
    : await applyReviewDecision(api, input);
  // Verification takes the account lock and rechecks the publication.
  // Release the pull request's connection before starting that transaction.
  const verification =
    store &&
    merged &&
    (await verifyMergedPull(store, input.repository, merged));
  return { message, ...(verification && { verification }) };
}

async function applyReviewDecision(
  api: GithubRequest,
  input: z.infer<typeof reviewDecisionSchema>,
  store?: Pick<PostgresStore, "owner" | "query">,
): Promise<{ message: string; merged?: PublishedPull }> {
  const root = `/repos/${input.repository}`;
  // The request names the commit, so its checks don't wait for the pull
  // request. A failure counts only when everything before it is in order.
  const checksPassed =
    input.action === "merge" ? passingChecks(api, root, input) : undefined;
  checksPassed?.catch(() => {});
  const [repo, pr] = await Promise.all([
    api(root).then((value) => gh.repository.parse(value)),
    api(`${root}/pulls/${input.number}`).then((value) => gh.pull.parse(value)),
  ]);
  ensure(
    repo.permissions?.push && !repo.archived && !repo.disabled,
    "Your GitHub account needs write access to review this repository.",
    403,
  );
  ensure(
    pr.head.sha === input.sha &&
      (!input.targetBranch || input.targetBranch === pr.base.ref) &&
      pr.base.ref === repo.default_branch &&
      pr.base.repo.full_name.toLowerCase() === input.repository.toLowerCase(),
    "This pull request changed. Refresh the queue before you review it.",
    409,
  );
  const publication =
    store &&
    (await reviewPublications(store, input.repository, [input.number])).get(
      input.number,
    );
  if (store)
    ensure(
      matchesPublication(publication, pr),
      "This pull request is not in this review queue.",
      404,
    );
  if (store)
    ensure(
      publication?.commit_sha === input.sha,
      "Refresh the queue. The published commit changed.",
      409,
    );
  if (input.action === "ready") {
    ensure(
      publication &&
        publication.commit_sha === input.sha &&
        pr.state === "open" &&
        pr.draft &&
        pr.node_id &&
        reviewEvidence(pr.body ?? undefined, input.sha),
      "Refresh the queue. Only a current draft with evidence can be marked ready.",
      409,
    );
    const result = z
      .object({
        data: z
          .object({
            markPullRequestReadyForReview: z
              .object({
                pullRequest: z.object({
                  id: z.string(),
                  isDraft: z.boolean(),
                  headRefOid: z.string(),
                }),
              })
              .nullish(),
          })
          .nullish(),
        errors: z.array(z.unknown()).optional(),
      })
      .parse(
        await api("/graphql", "POST", {
          query:
            "mutation Ready($id: ID!) { markPullRequestReadyForReview(input: {pullRequestId: $id}) { pullRequest { id isDraft headRefOid } } }",
          variables: { id: pr.node_id },
        }),
      );
    const ready = result.data?.markPullRequestReadyForReview?.pullRequest;
    ensure(
      !result.errors?.length &&
        ready &&
        !ready.isDraft &&
        ready.id === pr.node_id,
      "GitHub could not mark this draft ready. Check your repository access.",
      403,
    );
    ensure(
      ready.headRefOid === input.sha,
      "The commit changed. Refresh the queue before reviewing it.",
      409,
    );
    return {
      message: "Marked pull request #" + pr.number + " ready for review.",
    };
  }
  const message =
    input.action === "merge"
      ? `Merged pull request #${input.number} to ${repo.default_branch}.`
      : input.action === "deny"
        ? `Closed pull request #${input.number}.`
        : `Posted change request on pull request #${input.number}.`;
  if (input.action === "merge" && pr.merged)
    return { message, merged: { ...pr, repositoryId: repo.id } };
  if (input.action === "deny" && pr.state === "closed" && !pr.merged)
    return { message };
  ensure(pr.state === "open", "This pull request is no longer open.", 409);
  if (input.action === "merge") {
    ensure(
      !pr.draft && reviewEvidence(pr.body ?? undefined, pr.head.sha),
      "A ready PR with matching before and after evidence is required.",
      409,
    );
    ensure(
      await checksPassed,
      "All commit checks must pass before merge. Open GitHub if the check list is too large.",
      409,
    );
    ensure(
      !store || mergeAllowed(pr),
      "Check branch rules and merge status on GitHub.",
      409,
    );
    // shortcut: Use squash merges; add other methods when a repository requires them.
    ensure(
      repo.allow_squash_merge,
      "This repository does not allow squash merges. Merge on GitHub.",
      409,
    );
    const requestedAt = new Date().toISOString();
    const result = gh.merge.parse(
      await api(`${root}/pulls/${input.number}/merge`, "PUT", {
        sha: input.sha,
        merge_method: "squash",
      }),
    );
    ensure(
      result.merged,
      "GitHub did not merge this PR. Check its reviews, branch rules, or merge queue on GitHub.",
      409,
    );
    return {
      message,
      merged: {
        ...pr,
        repositoryId: repo.id,
        merged_at: requestedAt,
        merge_commit_sha: result.sha,
      },
    };
  } else if (input.action === "deny")
    await api(`${root}/pulls/${input.number}`, "PATCH", { state: "closed" });
  else {
    const marker = `<!-- lux-review:${createHash("sha256").update(input.requestId).digest("hex")} -->`;
    if (input.action !== "changes")
      return postReview(api, root, pr, input, marker);
    const body = `Changes requested for commit ${input.sha}:\n\n${input.feedback}\n\n${marker}`;
    const [user, comments] = await Promise.all([
      api("/user").then((value) => gh.user.parse(value)),
      api(`${root}/issues/${input.number}/comments?per_page=100`).then(
        (value) => gh.comments.parse(value),
      ),
    ]);
    const existing = comments.find(
      (c) => c.user.login === user.login && c.body?.includes(marker),
    );
    if (existing)
      ensure(
        existing.body === body,
        "This request ID was used for different feedback.",
        409,
      );
    else {
      ensure(
        comments.length < 100,
        "Open GitHub to comment on this long discussion.",
        409,
      );
      await api(`${root}/issues/${input.number}/comments`, "POST", { body });
    }
  }
  return { message };
}
export function reviewMediaPath(src: string, repository: string, sha: string) {
  const url = new URL(src),
    prefix = `/${repository}/${sha}/`;
  ensure(
    url.protocol === "https:" &&
      url.hostname === "raw.githubusercontent.com" &&
      !url.username &&
      !url.password &&
      !url.search &&
      !url.hash &&
      url.pathname.startsWith(prefix),
    "Evidence must use this repository and reviewed commit.",
    400,
  );
  const path = decodeURIComponent(url.pathname.slice(prefix.length));
  ensure(
    path.length < 500 &&
      path.split("/").every((p) => p && p !== "." && p !== "..") &&
      // oxlint-disable-next-line no-control-regex -- Reject control characters in untrusted paths or commands.
      !/[\\\u0000-\u001f]/.test(path) &&
      /\.(png|jpe?g|webp|gif|mp4|webm)$/i.test(path),
    "Unsupported evidence file.",
    400,
  );
  return path;
}
export function hostedReviewMedia(
  feed: ReviewFeed,
  installationId: number,
  basePath: "/api" | "/api/v1" = "/api",
  workspace?: string,
) {
  const media = (src: string, sha: string) => {
    if (new URL(src).hostname !== "raw.githubusercontent.com") return src;
    try {
      reviewMediaPath(src, feed.repository, sha);
    } catch {
      return src;
    }
    return `${basePath}/reviews/media?${new URLSearchParams({ installationId: String(installationId), repository: feed.repository, sha, src, ...(workspace ? { workspace } : {}) })}`;
  };
  return {
    ...feed,
    bugs: feed.bugs.map((pr) => ({
      ...pr,
      evidence: pr.evidence
        ? {
            ...pr.evidence,
            before: media(pr.evidence.before, pr.sha),
            after: media(pr.evidence.after, pr.sha),
            ...(pr.evidence.examples
              ? {
                  examples: pr.evidence.examples.map((e) => ({
                    ...e,
                    src: media(e.src, pr.sha),
                  })),
                }
              : {}),
          }
        : null,
    })),
  };
}
export async function reviewMedia(store: PostgresStore, request: Request) {
  const params = new URL(request.url).searchParams;
  const input = reviewRepositorySchema.parse({
    installationId: Number(params.get("installationId")),
    repository: params.get("repository"),
  });
  const sha = z
    .string()
    .regex(/^[a-f0-9]{40}$/)
    .parse(params.get("sha"));
  const path = reviewMediaPath(
    z.string().max(2000).parse(params.get("src")),
    input.repository,
    sha,
  );
  const { token } = await reviewGithub(store, input, { reuseCheck: true });
  // GitHub serves single byte ranges, so a video range request fetches only
  // that range. Other range forms get 416 below.
  const range = request.headers.get("range");
  const match = range ? /^bytes=(\d*)-(\d*)$/.exec(range) : null;
  const forward = match && (match[1] || match[2]) ? range : null;
  const upstream = await fetch(
    `https://api.github.com/repos/${input.repository}/contents/${path.split("/").map(encodeURIComponent).join("/")}?ref=${sha}`,
    {
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: "application/vnd.github.raw+json",
        "X-GitHub-Api-Version": "2022-11-28",
        ...(forward ? { Range: forward } : {}),
      },
      signal: AbortSignal.timeout(15000),
    },
  );
  const ext = path.split(".").at(-1)!.toLowerCase();
  const types: Record<string, string> = {
    png: "image/png",
    jpg: "image/jpeg",
    jpeg: "image/jpeg",
    webp: "image/webp",
    gif: "image/gif",
    mp4: "video/mp4",
    webm: "video/webm",
  };
  const headers: Record<string, string> = {
    "Content-Type": types[ext]!,
    "Cache-Control": "private, no-store",
    "X-Content-Type-Options": "nosniff",
    "Accept-Ranges": "bytes",
  };
  const max = 20_000_000;
  const total = (value: string | null) =>
    Number(/\/(\d+)$/.exec(value || "")?.[1]);
  if (upstream.status === 416) {
    await upstream.body?.cancel();
    const size = total(upstream.headers.get("content-range"));
    ensure(!(size > max), "Evidence exceeds the 20 MB limit.", 413);
    return new Response(null, {
      status: 416,
      headers: { ...headers, "Content-Range": `bytes */${size || 0}` },
    });
  }
  ensure(upstream.ok, "Evidence is unavailable on GitHub.", 502);
  const contentRange = upstream.headers.get("content-range");
  const length = Number(upstream.headers.get("content-length"));
  const size =
    upstream.status === 206 ? total(contentRange) : length || undefined;
  if (size !== undefined && !(size <= max)) {
    await upstream.body?.cancel();
    ensure(false, "Evidence exceeds the 20 MB limit.", 413);
  }
  // Stream a sized response as GitHub sends it.
  if (
    upstream.body &&
    length &&
    (upstream.status === 206 || (!range && upstream.status === 200))
  )
    return new Response(upstream.body, {
      status: upstream.status,
      headers: {
        ...headers,
        "Content-Length": String(length),
        ...(upstream.status === 206 && contentRange
          ? { "Content-Range": contentRange }
          : {}),
      },
    });
  // Without a length or a served range, read the file and slice it here.
  const reader = upstream.body!.getReader(),
    chunks: Uint8Array[] = [];
  let read = 0;
  try {
    for (;;) {
      const value = await reader.read();
      if (value.done) break;
      read += value.value.length;
      ensure(read <= max, "Evidence exceeds the 20 MB limit.", 413);
      chunks.push(value.value);
    }
  } finally {
    await reader.cancel();
  }
  const bytes = Buffer.concat(chunks);
  if (range) {
    if (!forward || !match)
      return new Response(null, {
        status: 416,
        headers: { ...headers, "Content-Range": `bytes */${read}` },
      });
    const start = match[1]
      ? Number(match[1])
      : Math.max(0, read - Number(match[2]));
    const end =
      match[1] && match[2] ? Math.min(read - 1, Number(match[2])) : read - 1;
    if (start > end || start >= read)
      return new Response(null, {
        status: 416,
        headers: { ...headers, "Content-Range": `bytes */${read}` },
      });
    return new Response(bytes.subarray(start, end + 1), {
      status: 206,
      headers: {
        ...headers,
        "Content-Range": `bytes ${start}-${end}/${read}`,
        "Content-Length": String(end - start + 1),
      },
    });
  }
  return new Response(bytes, {
    headers: { ...headers, "Content-Length": String(read) },
  });
}
