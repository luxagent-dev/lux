import { useCallback } from "react";
import { oldestReviewFirst } from "../src/review-order.ts";
import type { PreviewCheckView } from "../src/preview-checks.ts";
import type { Review, ReviewFeed } from "../src/reviews.ts";
import { keptReads, useKept } from "./kept-reads.ts";
import type { RequestFn } from "./model.ts";
import { useRead } from "./read-error.tsx";

// What the two halves of Reviews share: the GitHub connection, its
// repositories, the tests, and the fixes of the chosen repository.

/** Long enough to switch back and forth without asking again. */
const RECENT_MS = 60_000;

export type Rule = {
  id: string;
  installation_id: number;
  repository_id: number;
  repository_name: string;
  environment: string;
  agent_id: string;
  enabled: boolean;
  max_runs_per_day: number;
};
export type Connection = {
  configured: boolean;
  installations: { installation_id: number; account_login: string }[];
  rules: Rule[];
};
type Repository = { id: number; full_name: string };
export type RepositoryPage = { repositories: Repository[]; hasMore: boolean };

export const CONNECTION = "github-connection";
const CHOSEN = "fixes-source";

export const readConnection = (request: RequestFn) =>
  keptReads(request).read(
    CONNECTION,
    () => request<Connection>("/api/deployments/github"),
    RECENT_MS,
  );
/** After a change to the connection or its rules. */
export const renewConnection = (request: RequestFn) =>
  keptReads(request).renew(CONNECTION, () =>
    request<Connection>("/api/deployments/github"),
  );

const repositoriesKey = (installation: number) =>
  `github-repositories:${installation}`;
export const keptRepositories = (request: RequestFn, installation: number) =>
  keptReads(request).get<RepositoryPage>(repositoriesKey(installation))
    ?.repositories ?? [];
/** One page of repositories. The first is kept. */
export function readRepositories(
  request: RequestFn,
  installation: number,
  page = 1,
) {
  const load = () =>
    request<RepositoryPage>(
      `/api/deployments/github/repositories?installationId=${installation}&page=${page}`,
    );
  return page === 1
    ? keptReads(request).read(repositoriesKey(installation), load, RECENT_MS)
    : load();
}

/** The account and repository whose fixes are open, or would open. */
export function useFixSource(request: RequestFn, opened?: string) {
  const reads = keptReads(request);
  const connection = useKept<Connection>(request, CONNECTION);
  const chosen = useKept<{
    installation: number;
    repository: string;
  }>(request, CHOSEN);
  const installations = connection?.installations;
  const owner = opened?.split("/")[0]?.toLowerCase();
  const installation =
    (owner
      ? installations?.find(
          (item) => item.account_login.toLowerCase() === owner,
        )
      : (installations?.find(
          (item) => item.installation_id === chosen?.installation,
        ) ?? installations?.[0])
    )?.installation_id || 0;
  const first = useKept<RepositoryPage>(request, repositoriesKey(installation));
  const last = chosen?.installation === installation ? chosen.repository : "";
  const available =
    first?.hasMore ||
    first?.repositories.some((item) => item.full_name === last);
  const repository =
    opened || (available && last) || first?.repositories[0]?.full_name || "";
  const choose = useCallback(
    (installation: number, repository = "") =>
      reads.set(CHOSEN, { installation, repository }),
    [reads],
  );
  const connect = useCallback(() => readConnection(request), [request]);
  const connectionError = useRead(connect);
  const readFirst = useCallback(
    async () =>
      installation ? readRepositories(request, installation) : undefined,
    [request, installation],
  );
  const repositoryError = useRead(readFirst);
  return {
    connection,
    installation,
    repository,
    first,
    choose,
    connectionError: connection ? null : connectionError,
    repositoryError: first ? null : repositoryError,
    retry: () =>
      void (installation ? readFirst() : connect()).catch(() => undefined),
  };
}
export type FixSource = ReturnType<typeof useFixSource>;

/** The list of fixes as it was last on screen. */
export type KeptFixes = { feed: ReviewFeed; bugs: Review[]; page: number };
export const fixesKey = (installation: number, repository: string) =>
  `fixes:${installation}:${repository.toLowerCase()}`;

// The API pages oldest first. Show the newest loaded fixes first, while
// retaining manual moves and the recording queue's order.
export function arrangeFixes(fixes: Review[], order: string[] = []) {
  const published = fixes.every((item) => item.publication);
  const place = (item: Review) => {
    const index = order.indexOf(item.id);
    return index < 0 ? 1e6 : index;
  };
  return [...fixes].sort(
    (a, b) =>
      place(a) - place(b) ||
      (published ? oldestReviewFirst(b, a) : oldestReviewFirst(a, b)),
  );
}

/** Reads the fixes again, as many pages as are on screen. */
export function readFixes(
  request: RequestFn,
  installationId: number,
  repository: string,
  maxAge = 0,
) {
  const reads = keptReads(request);
  const key = fixesKey(installationId, repository);
  return reads.read(
    key,
    async (): Promise<KeptFixes> => {
      const page = reads.get<KeptFixes>(key)?.page ?? 1;
      const feeds = await Promise.all(
        Array.from({ length: page }, (_, index) =>
          request<ReviewFeed>("/api/reviews/search", "POST", {
            installationId,
            repository,
            page: index + 1,
          }),
        ),
      );
      const fixes = new Map(
        feeds.flatMap((feed) => feed.bugs).map((item) => [item.id, item]),
      );
      return {
        feed: { ...feeds[0]!, hasMore: feeds.at(-1)!.hasMore },
        bugs: arrangeFixes([...fixes.values()]),
        page,
      };
    },
    maxAge,
  );
}

export const TESTS = "pull-request-tests";
export const loadTests = async (request: RequestFn) =>
  (
    await request<{ checks: PreviewCheckView[] }>(
      "/api/deployments/github/preview-checks?limit=50",
    )
  ).checks;

// One row per pull request: its newest commit. The host can deploy a commit
// twice, so a skipped copy gives way to the check that ran.
export function latestPerPull(checks: PreviewCheckView[]) {
  const rows = new Map<string, PreviewCheckView>();
  for (const check of checks) {
    if (!check.pullRequest) continue;
    const key = `${check.repository}#${check.pullRequest.number}`;
    const shown = rows.get(key);
    if (
      !shown ||
      (shown.state === "skipped" && check.sha === shown.sha && check.runId)
    )
      rows.set(key, check);
  }
  return [...rows.values()];
}

/**
 * The numbers beside Tests and Fixes, on both pages. They come from the lists
 * those pages show, and appear once both are known.
 */
export function useReviewCounts(
  request: RequestFn,
  source: FixSource,
  load: boolean,
) {
  const { connection, installation, repository, first } = source;
  const tests = useKept<PreviewCheckView[]>(request, TESTS);
  const fixes = useKept<KeptFixes>(request, fixesKey(installation, repository));
  const readTests = useCallback(
    () => keptReads(request).read(TESTS, () => loadTests(request), RECENT_MS),
    [request],
  );
  const testsError = useRead(load ? readTests : undefined);
  const readList = useCallback(
    async () =>
      installation && repository
        ? readFixes(request, installation, repository, RECENT_MS)
        : undefined,
    [request, installation, repository],
  );
  const fixesError = useRead(load ? readList : undefined);
  const noFixes =
    source.connectionError ||
    source.repositoryError ||
    fixesError ||
    (connection && !installation) ||
    (first && !repository);
  if (!(tests || testsError) || !(fixes || noFixes)) return {};
  return {
    tests: tests && latestPerPull(tests).length,
    fixes: fixes && fixes.bugs.length + (fixes.feed.hasMore ? "+" : ""),
  };
}
