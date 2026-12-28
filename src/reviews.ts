import { createHash } from "node:crypto";
import { oldestReviewFirst } from "./review-order.ts";
import * as z from "zod";
import { ensure } from "./domain.ts";
import {
  gh,
  githubClient,
  userAccessToken,
  installationRepositoryPage,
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
const evidenceSchema = z
  .object({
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
  })
  .refine((v) => v.kind !== "image" || v.focus);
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
export type ReviewEvidence = NonNullable<ReturnType<typeof reviewEvidence>>;
export type Review = {
  id: string;
  title: string;
  sha: string;
  createdAt?: string;
  url: string;
  draft: boolean;
  author?: string;
  evidence: ReviewEvidence | null;
};
export type ReviewFeed = {
  repository: string;
  targetBranch: string;
  bugs: Review[];
  hasMore: boolean;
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
  let permitted =
    options.reuseCheck === true &&
    checked !== undefined &&
    Date.now() - checked < permittedFor;
  for (let page = 1; !permitted && page <= 100; page++) {
    const result = await installationRepositoryPage(
      token,
      input.installationId,
      page,
    );
    if (
      result.repositories.some(
        (r) => r.full_name.toLowerCase() === input.repository.toLowerCase(),
      )
    ) {
      permitted = true;
      break;
    }
    if (!result.hasMore) break;
  }
  ensure(permitted, "Choose a repository from this GitHub installation.", 403);
  if (permittedRepositories.size >= 1000) permittedRepositories.clear();
  permittedRepositories.set(
    key,
    checked && options.reuseCheck ? checked : Date.now(),
  );
  const api = githubClient(token);
  return { api, token };
}
export async function listReviews(
  api: GithubRequest,
  raw: unknown,
): Promise<ReviewFeed> {
  const input = reviewSearchSchema.parse(raw),
    root = `/repos/${input.repository}`;
  const repo = gh.repository.parse(await api(root));
  const pulls = gh.pulls.parse(
    await api(
      `${root}/pulls?state=open&base=${encodeURIComponent(repo.default_branch)}&sort=created&direction=asc&per_page=100&page=${input.page}`,
    ),
  );
  const hasMore = pulls.length === 100;
  if (input.number && !pulls.some((pr) => pr.number === input.number)) {
    const pr = gh.pull.parse(await api(`${root}/pulls/${input.number}`));
    ensure(
      pr.state === "open" &&
        pr.base.ref === repo.default_branch &&
        pr.base.repo.full_name.toLowerCase() === input.repository.toLowerCase(),
      "This pull request is not in this review queue.",
      404,
    );
    pulls.unshift(pr);
  }
  return {
    repository: input.repository,
    targetBranch: repo.default_branch,
    hasMore,
    bugs: pulls
      .map((pr) => ({
        id: String(pr.number),
        title: pr.title,
        sha: pr.head.sha,
        createdAt: pr.created_at,
        url: `https://github.com/${input.repository}/pull/${pr.number}`,
        draft: Boolean(pr.draft),
        author: pr.user.login,
        evidence: reviewEvidence(pr.body ?? undefined, pr.head.sha),
      }))
      .filter((pr: Review) => pr.evidence !== null)
      .sort(oldestReviewFirst),
  };
}
export async function decideReview(api: GithubRequest, raw: unknown) {
  const input = reviewDecisionSchema.parse(raw),
    root = `/repos/${input.repository}`;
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
      pr.base.ref === repo.default_branch &&
      pr.base.repo.full_name.toLowerCase() === input.repository.toLowerCase(),
    "This pull request changed. Refresh the queue before you review it.",
    409,
  );
  const message =
    input.action === "merge"
      ? `Merged pull request #${input.number} to ${repo.default_branch}.`
      : input.action === "deny"
        ? `Closed pull request #${input.number}.`
        : `Posted change request on pull request #${input.number}.`;
  if (input.action === "merge" && pr.merged) return { message };
  if (input.action === "deny" && pr.state === "closed" && !pr.merged)
    return { message };
  ensure(pr.state === "open", "This pull request is no longer open.", 409);
  if (input.action === "merge") {
    ensure(
      !pr.draft && reviewEvidence(pr.body ?? undefined, pr.head.sha),
      "A ready PR with matching before and after evidence is required.",
      409,
    );
    const [checks, status] = await Promise.all([
      api(`${root}/commits/${input.sha}/check-runs?per_page=100`).then(
        (value) => gh.checkRuns.parse(value),
      ),
      api(`${root}/commits/${input.sha}/status?per_page=100`).then((value) =>
        gh.status.parse(value),
      ),
    ]);
    ensure(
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
        (!status.total_count || status.state === "success"),
      "All commit checks must pass before merge. Open GitHub if the check list is too large.",
      409,
    );
    // shortcut: Use squash merges; add other methods when a repository requires them.
    ensure(
      repo.allow_squash_merge,
      "This repository does not allow squash merges. Merge on GitHub.",
      409,
    );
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
  } else if (input.action === "deny")
    await api(`${root}/pulls/${input.number}`, "PATCH", { state: "closed" });
  else {
    const marker = `<!-- lux-review:${createHash("sha256").update(input.requestId).digest("hex")} -->`;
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
