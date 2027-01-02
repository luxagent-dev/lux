import type { Pool } from "pg";
import * as z from "zod";
import { connectionToken } from "./benchmark-feedback.ts";
import { ensure } from "./domain.ts";
import { githubLimit } from "./github-limit.ts";
import { readPage } from "./outcome-refresh.ts";

// Reads what Lux doesn't save about a linked pull request: its description,
// branches, commit count and files. Nothing here is stored or logged, and a
// private repository is refused even when the connection can read it.

const user = z.object({ login: z.string(), type: z.string() }).nullish();
const pull = z.object({
  id: z.number().int().positive(),
  number: z.number().int().positive(),
  body: z.string().nullish(),
  user,
  commits: z.number().int(),
  additions: z.number().int(),
  deletions: z.number().int(),
  changed_files: z.number().int(),
  head: z.object({
    ref: z.string(),
    sha: z.string().regex(/^[a-f0-9]{40}$/),
    repo: z.object({ full_name: z.string() }).nullish(),
  }),
  base: z.object({
    ref: z.string(),
    repo: z.object({ full_name: z.string(), private: z.boolean() }),
  }),
});
const file = z.object({
  filename: z.string(),
  previous_filename: z.string().optional(),
  status: z.string(),
  additions: z.number().int().nonnegative(),
  deletions: z.number().int().nonnegative(),
  patch: z.string().optional(),
});
const PAGE = 20;

type Linked = { repository: string; number: number; github_id: string | null };

// A server error would hide the reason and blame Lux, so GitHub's failures don't
// use one.
async function read(path: string, token?: string) {
  const ask = (token?: string) =>
    fetch(`https://api.github.com/${path}`, {
      signal: AbortSignal.timeout(8000),
      cache: "no-store",
      headers: {
        Accept: "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
    }).catch(() => undefined);
  let response = await ask(token);
  // GitHub can end a token before the time Lux recorded. The pull request is
  // public, so it can still be read without one.
  if (token && response?.status === 401) {
    await response.body?.cancel();
    response = await ask();
  }
  ensure(response, "GitHub didn't answer. Try again in a minute.", 424);
  ensure(
    ![404, 410, 451].includes(response.status),
    "GitHub no longer shows this pull request.",
    404,
  );
  const limited = githubLimit(response);
  ensure(!limited, limited ?? "", 429);
  ensure(response.ok, "GitHub didn't answer. Try again in a minute.", 424);
  // What GitHub sent must not reach an error message or a log.
  return readPage(response, 32_000_000).catch(() => null);
}

/** The live pull request, with one page of its files when asked for. */
export async function readBenchmarkPull(
  pool: Pool,
  linked: Linked,
  page?: number,
) {
  const connection = process.env.LUX_OUTCOME_GITHUB_CONNECTION;
  // Public reads also work without the connection, at a lower limit.
  const token = connection
    ? await connectionToken(pool, connection, Date.now() + 5000).catch(
        () => undefined,
      )
    : undefined;
  const root = `repos/${linked.repository}/pulls/${linked.number}`;
  const head = async () => {
    const found = pull.safeParse(await read(root, token));
    ensure(found.success, "Lux couldn't read this pull request.", 424);
    return found.data;
  };
  let data = await head();
  let second: unknown = null;
  // GitHub doesn't say which commit a page of files is from. A push during
  // the read would label one version's lines with the other's commit, so the
  // commit must be the same before and after. One push gets a second try.
  for (let tries = 0; page; tries++) {
    second = await read(`${root}/files?per_page=${PAGE}&page=${page}`, token);
    const after = await head();
    const same = after.head.sha === data.head.sha;
    data = after;
    if (same) break;
    ensure(tries < 1, "Lux couldn't read these files.", 424);
  }
  ensure(
    !data.base.repo.private &&
      data.number === linked.number &&
      (!linked.github_id || linked.github_id === String(data.id)),
    "GitHub no longer shows this pull request.",
    404,
  );
  const files = page
    ? z.array(file).max(PAGE).safeParse(second)
    : { success: true as const, data: [] };
  ensure(files.success, "Lux couldn't read these files.", 424);
  return {
    repository: data.base.repo.full_name,
    description: data.body ?? "",
    bot: data.user?.type === "Bot",
    sha: data.head.sha,
    branch: data.head.ref,
    // Gone when someone deletes the fork.
    branchRepository: data.head.repo?.full_name ?? null,
    target: data.base.ref,
    commits: data.commits,
    additions: data.additions,
    deletions: data.deletions,
    changedFiles: data.changed_files,
    files: files.data.map(({ patch, ...info }) => ({
      ...info,
      patch:
        patch && patch.length <= 64_000 && patch.split("\n").length <= 1200
          ? patch
          : undefined,
    })),
    hasMore:
      !!page &&
      files.data.length === PAGE &&
      page * PAGE < data.changed_files &&
      page < 150,
  };
}
export type BenchmarkPullDetail = Awaited<ReturnType<typeof readBenchmarkPull>>;
