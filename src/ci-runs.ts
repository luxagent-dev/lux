import * as z from "zod";
import { summarizeCi, type CiRun } from "./ci-summary.ts";
import { ensure } from "./domain.ts";
import {
  deploymentSettings,
  github,
  userAccessToken,
} from "./github-deployments.ts";
import { identityKind } from "./identity.ts";
import { ciRunsQuery } from "./operational-log-inputs.ts";
import { log } from "./operational-logs.ts";
import { admitOperatorRead } from "./operator-runs.ts";
import type { PostgresStore } from "./postgres.ts";
import { repository } from "./repository.ts";

const ACTIONS = `/repos/${repository}/actions`;
// A shared answer from GitHub is reused for this long, a failed one too.
const FRESH_MS = 5 * 60000;
// Each new run costs one more request. More than this waits for a later visit.
const NEW_RUNS = 30;
const DAY_MS = 24 * 60 * 60000;

const runList = z.object({
  total_count: z.number(),
  workflow_runs: z.array(
    z.object({
      id: z.number(),
      display_title: z.string(),
      conclusion: z.string().nullable(),
      run_started_at: z.iso.datetime(),
    }),
  ),
});
const jobList = z.object({
  jobs: z.array(
    z.object({
      conclusion: z.string().nullable(),
      started_at: z.iso.datetime().nullable(),
      completed_at: z.iso.datetime().nullable(),
    }),
  ),
});

type Database = Pick<PostgresStore, "query">;

export async function saveSourceLines(
  database: { query(sql: string, values: unknown[]): Promise<unknown> },
  sha: string,
  lines: number,
) {
  await database.query(
    "INSERT INTO lux_source_lines(source_sha,lines) VALUES($1,$2) ON CONFLICT(source_sha) DO NOTHING",
    [sha, lines],
  );
}

// GitHub allows 60 requests an hour without a sign-in, counted for each
// address, and hosts share addresses. The operator's own GitHub connection has
// a higher limit, so use it when there is one.
async function githubReader(store: PostgresStore) {
  let token = await deploymentSettings(store)
    .then(({ installations }) =>
      installations[0]
        ? userAccessToken(store, installations[0].installation_id)
        : undefined,
    )
    .catch(() => undefined);
  return async <T>(schema: z.ZodType<T>, path: string) => {
    if (token)
      try {
        return await github(schema, path, token);
      } catch {
        token = undefined;
      }
    return github(schema, path);
  };
}

// Saves the passing release checks that finished since the last saved one.
async function saveNewRuns(store: PostgresStore) {
  const saved = await store.query(
    "SELECT run_id::text AS id,started_at FROM lux_ci_runs ORDER BY started_at DESC LIMIT 500",
  );
  const known = new Set(saved.rows.map((row) => Number(row.id)));
  const newest = saved.rows[0] ? Number(new Date(saved.rows[0].started_at)) : 0;
  const read = await githubReader(store);
  // Checks overlap, so an older one can finish after a newer one was saved.
  const since = new Date(newest - DAY_MS).toISOString().slice(0, 19);
  const path = `${ACTIONS}/workflows/queue-integration.yml/runs?status=success&per_page=100&created=${encodeURIComponent(`>=${since}Z`)}`;
  let list = await read(runList, path);
  // Oldest first, so a visit after a long break leaves no gap behind it.
  const last = Math.ceil(list.total_count / 100);
  if (last > 1) list = await read(runList, `${path}&page=${last}`);
  const runs = list.workflow_runs
    .flatMap((run) => {
      // The workflow also runs diagnostics, which are not release checks.
      const sha = run.display_title.match(/^Integrate ([a-f0-9]{40})\b/)?.[1];
      return sha && run.conclusion === "success" && !known.has(run.id)
        ? [{ ...run, sha }]
        : [];
    })
    .reverse()
    .slice(0, NEW_RUNS);
  await Promise.all(
    runs.map(async (run) => {
      const { jobs } = await read(
        jobList,
        `${ACTIONS}/runs/${run.id}/jobs?per_page=100`,
      );
      const times = jobs.flatMap((job) =>
        job.conclusion &&
        job.conclusion !== "skipped" &&
        job.started_at &&
        job.completed_at
          ? [
              [
                Date.parse(job.started_at),
                Date.parse(job.completed_at),
              ] as const,
            ]
          : [],
      );
      const seconds = Math.round(
        (Math.max(...times.map(([, end]) => end)) -
          Math.min(...times.map(([start]) => start))) /
          1000,
      );
      if (!times.length || seconds <= 0) return;
      await store.query(
        "INSERT INTO lux_ci_runs(run_id,source_sha,started_at,seconds,job_seconds) VALUES($1,$2,$3,$4,$5) ON CONFLICT(run_id) DO NOTHING",
        [
          run.id,
          run.sha,
          run.run_started_at,
          seconds,
          Math.round(
            times.reduce((total, [start, end]) => total + end - start, 0) /
              1000,
          ),
        ],
      );
    }),
  );
}

type Checked = { checkedAt: string; error: string | null };
let latest: { expires: number; value: Promise<Checked> } | undefined;
function checkGithub(store: PostgresStore) {
  if (latest && latest.expires > Date.now()) return latest.value;
  const value = saveNewRuns(store).then(
    () => ({ checkedAt: new Date().toISOString(), error: null }),
    (error) => {
      log.warn("ci_runs.refresh.failed", { error });
      return {
        checkedAt: new Date().toISOString(),
        error: "GitHub did not answer, so newer runs may be missing.",
      };
    },
  );
  latest = { expires: Date.now() + FRESH_MS, value };
  return value;
}

async function savedRuns(database: Database, limit: number): Promise<CiRun[]> {
  const { rows } = await database.query(
    `SELECT r.run_id::text AS id,r.source_sha AS sha,r.started_at,r.seconds,r.job_seconds,l.lines
     FROM lux_ci_runs r LEFT JOIN lux_source_lines l USING(source_sha)
     ORDER BY r.started_at DESC,r.run_id DESC LIMIT $1`,
    [limit],
  );
  return rows.reverse().map((row) => ({
    id: Number(row.id),
    url: `https://github.com/${repository}/actions/runs/${row.id}`,
    sha: row.sha,
    startedAt: new Date(row.started_at).toISOString(),
    seconds: row.seconds,
    jobSeconds: row.job_seconds,
    lines: row.lines,
    minutesPerMillionLines: row.lines
      ? Number((row.seconds / 60 / (row.lines / 1e6)).toFixed(2))
      : null,
  }));
}

// How long Lux's own release checks take, oldest first. saved reads only what
// earlier visits stored, so the page can appear before GitHub answers.
export async function readCiRuns(
  store: PostgresStore,
  raw: unknown,
  access?: { owner: string; scopes: string[] },
  { saved = false }: { saved?: boolean } = {},
) {
  const { limit } = ciRunsQuery.parse(raw);
  await admitOperatorRead(store, access);
  ensure(
    identityKind() === "clerk",
    "CI times are only available on luxagent.dev.",
    409,
  );
  const checked = saved
    ? { checkedAt: null, error: null }
    : await checkGithub(store);
  const runs = await savedRuns(store, limit);
  return { ...checked, summary: summarizeCi(runs), runs };
}
