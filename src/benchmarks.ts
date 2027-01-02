import { feedbackQuery, readFeedback } from "./benchmark-feedback.ts";
import { readBenchmarkPull } from "./benchmark-pull.ts";
import { reviewEvidence } from "./review-evidence.ts";
import { repairEvidencePath } from "./repair-plan.ts";
import {
  reviewPublications,
  matchesPublication,
} from "./review-publications.ts";
import type { Pool } from "pg";
import { runFinished } from "./run-transitions.ts";
import * as z from "zod";
import {
  benchmarkDecision,
  benchmarkMarkSchema,
  type BenchmarkResult,
  type Benchmarks,
} from "./benchmark-inputs.ts";
import { runCost } from "./costs.ts";
import type { CustomerAccess } from "./customer-access.ts";
import { ensure, type Run } from "./domain.ts";
import { jsonBody } from "./request-body.ts";
import { identityKind } from "./identity.ts";
import { log } from "./operational-logs.ts";
import { operatorRole, requireOperator } from "./operator-access.ts";
import { admitOperator } from "./operator-admins.ts";
import { admitOperationalUsage } from "./operator-logs.ts";
import { publicPull } from "./outcome-github.ts";
import { PostgresStore } from "./postgres.ts";
import {
  currentWorkspaceRequest,
  requireWorkspaceGrant,
} from "./workspace-request.ts";

const CATALOG = "__public_catalog__";

// One change at a time, by a person or by Lux.
export const benchmarkStore = (pool: Pool) =>
  new PostgresStore("__benchmarks__", pool);

// The workspaces a person belongs to. Opening a run still checks their role.
const MEMBER_OF = `(r.owner=$1 OR EXISTS(SELECT FROM lux_workspace_members m
  JOIN lux_workspaces w ON w.owner=m.owner AND w.deleted_at IS NULL
  WHERE m.owner=r.owner AND m.actor=$1 AND m.revoked_at IS NULL))`;

export async function readBenchmarks(
  store: PostgresStore,
): Promise<Benchmarks> {
  await requireOperator(store, "read");
  const [runs, results] = await Promise.all([
    store.query(
      `SELECT r.run_id AS id,r.repository,r.language,r.effort,
        (SELECT data->>'createdAt' FROM lux_records WHERE owner=r.owner AND kind='run' AND id=r.run_id) AS "startedAt",
        (SELECT string_agg(DISTINCT model, ', ' ORDER BY model) FROM lux_model_usage WHERE owner=r.owner AND run_id=r.run_id) AS model,r.usd_micros::float8 AS "usdMicros",
        r.check_usd_micros::float8 AS "checkUsdMicros",
        (r.owner IS NOT NULL AND ${MEMBER_OF}) AS "canOpen"
       FROM lux_benchmark_runs r ORDER BY "startedAt" DESC NULLS LAST,r.marked_at DESC,r.run_id`,
      [store.owner],
    ),
    store.query(
      `SELECT b.id::text AS id,b.run_id AS "runId",b.result,b.title,b.author,
        coalesce(b.fix_model,(
          SELECT string_agg(DISTINCT u.model, ', ' ORDER BY u.model)
          FROM lux_outcome_publications l JOIN lux_model_usage u ON u.owner=l.owner AND u.run_id=l.run_id
          JOIN lux_outcome_pulls published ON published.id=l.pull_id
          WHERE l.discovery_run_id=b.run_id AND l.finding_id=b.finding_id
            AND published.number=p.number AND published.repository=p.repository
        )) AS fix_model,b.fix_effort,p.merged_at,
        coalesce(p.current_repository,p.repository) AS repository,p.number,p.opened_at,
        CASE WHEN b.result<>'unchecked' THEN p.state
          WHEN p.github_id IS NOT NULL AND p.updated_at IS NOT NULL
          AND p.attempts=0 AND p.redirect_id IS NULL
          AND (p.notified_at IS NULL OR p.notified_at<=p.updated_at)
          AND (b.run_id IS NULL OR r.repository=coalesce(p.current_repository,p.repository))
          THEN p.state END AS state,
        coalesce(b.finding_id,p.external_finding) AS finding,
        p.github_id,p.external_finding,p.external_investigation,
        (r.owner IS NOT NULL AND ${MEMBER_OF}) AS can_open
       FROM lux_benchmark_results b LEFT JOIN lux_outcome_pulls p ON p.id=b.pull_id
       LEFT JOIN lux_benchmark_runs r ON r.run_id=b.run_id
       ORDER BY p.opened_at DESC NULLS LAST,p.number DESC,b.id`,
      [store.owner],
    ),
  ]);
  // An imported finding can have several fixes. Prefer a saved verdict,
  // then a merge, then an open replacement over a closed attempt.
  const priority = {
    overridden: 0,
    human: 4,
    merge: 3,
    pending: 2,
    needs_review: 1,
    unchecked: 0,
  };
  // Only an attached catalog pull can connect an import to a native run.
  // A matching UUID alone cannot establish which workspace owns it.
  const aliases = new Map<string, string | null>();
  for (const row of results.rows) {
    if (
      !row.runId ||
      !row.external_finding ||
      row.external_finding !== row.finding ||
      (row.external_investigation && row.external_investigation !== row.runId)
    )
      continue;
    const alias = row.repository + ":" + row.finding;
    if (!aliases.has(alias)) aliases.set(alias, row.runId);
    else if (aliases.get(alias) !== row.runId) aliases.set(alias, null);
  }
  const groupRuns = new Map<string, string>();
  const selected = new Map<string, Benchmarks["results"][number]>();
  const entries = results.rows.map((row) => {
    const attached = aliases.get(row.repository + ":" + row.finding);
    const scope =
      row.runId ??
      (attached &&
      (!row.external_investigation || row.external_investigation === attached)
        ? attached
        : row.repository + ":" + (row.external_investigation ?? ""));
    const key = row.finding
      ? "finding:" + scope + ":" + row.finding
      : row.github_id
        ? "pull:" + row.github_id
        : "result:" + row.id;
    if (row.runId) groupRuns.set(key, row.runId);
    const decision = benchmarkDecision(row.result, row.state, !!row.merged_at);
    const prior = selected.get(key);
    const result: Benchmarks["results"][number] = {
      decision,
      id: row.id,
      runId: row.runId,
      findingId: row.can_open ? row.finding : null,
      result: row.result,
      pull: row.title
        ? {
            url: `https://github.com/${row.repository}/pull/${row.number}`,
            repository: row.repository,
            number: row.number,
            title: row.title,
            author: row.author,
            fixModel: row.fix_model,
            fixEffort: row.fix_effort,
            mergedAt: row.merged_at?.toISOString() ?? null,
            state: row.state,
            openedAt: row.opened_at?.toISOString() ?? null,
          }
        : null,
    };
    if (
      !prior ||
      row.result === "false_positive" ||
      priority[decision] > priority[prior.decision] ||
      (decision === prior.decision &&
        row.runId &&
        !prior.runId &&
        prior.result !== "false_positive")
    )
      selected.set(key, result);
    return { key, result };
  });
  return {
    runs: runs.rows,
    results: entries.map(({ key, result }) => {
      const winner = selected.get(key)!;
      result.runId = groupRuns.get(key) ?? null;
      if (winner !== result && winner.result === "false_positive")
        result.decision = "overridden";
      return winner === result
        ? result
        : { ...result, groupedUnder: winner.id };
    }),
  };
}

// The signed-in person, when they may mark runs. Admin access belongs to them,
// whichever workspace is open.
export async function benchmarkAdmin(store: PostgresStore) {
  if (identityKind() !== "clerk") return null;
  const person = currentWorkspaceRequest()?.actor ?? store.owner;
  const role = await operatorRole(store, person);
  return role && role !== "viewer" ? person : null;
}

export function eligibleInvestigation(run: Run) {
  return (
    run.investigation &&
    !run.investigation.private &&
    run.snapshot?.project &&
    !run.snapshot.project.privateRepository &&
    !run.pullRequest &&
    !run.fixCheck &&
    !run.nativeCheck &&
    !run.repair &&
    runFinished(run)
  );
}

// The run, if this person can open it in its own workspace.
async function openRun(store: PostgresStore, id: string) {
  const { rows } = await store.query(
    `SELECT r.owner FROM lux_records r WHERE r.kind='run' AND r.id=$2 AND r.owner IN (
       SELECT $1 UNION SELECT owner FROM lux_workspace_members WHERE actor=$1 AND revoked_at IS NULL)`,
    [store.owner, id],
  );
  const owner = rows[0]?.owner as string | undefined;
  ensure(owner, "Run not found.", 404);
  const workspace = new PostgresStore(owner, store.pool);
  const request = currentWorkspaceRequest();
  if (owner !== store.owner) {
    ensure(request, "Run not found.", 404);
    await requireWorkspaceGrant(workspace, {
      ...request,
      owner,
      company: true,
      method: "GET",
      path: `/api/runs/${id}`,
    });
  }
  const run = await workspace.get("run", id);
  ensure(
    run.investigation &&
      !run.investigation.private &&
      !run.snapshot.project.privateRepository,
    "Only a run on a public repository can be a benchmark.",
    409,
  );
  ensure(
    eligibleInvestigation(run),
    "Only a finished investigation can be a benchmark.",
    409,
  );
  return { workspace, run, repository: run.investigation.repository };
}

export async function findingIds(workspace: PostgresStore, runId: string) {
  const { rows } = await workspace.query(
    "SELECT id FROM lux_records WHERE owner=$1 AND kind='finding' AND data->>'runId'=$2",
    [workspace.owner, runId],
  );
  return rows.map((row) => row.id as string);
}

const estimate = async (workspace: PostgresStore, run: Run) => {
  const cost = await runCost(workspace, run);
  return cost.status === "estimated" ? cost.totalEstimatedMicros : null;
};

// The run, and the checks of its findings, which are runs of their own.
export async function costs(
  workspace: PostgresStore,
  run: Run,
  findings: string[],
) {
  const { rows } = await workspace.query(
    `SELECT data FROM lux_records WHERE owner=$1 AND kind='run'
      AND data->'nativeCheck'->>'findingId'=ANY($2)`,
    [workspace.owner, findings],
  );
  const [own, ...checks] = await Promise.all(
    [run, ...rows.map((row) => row.data as Run)].map((one) =>
      estimate(workspace, one),
    ),
  );
  return {
    run: own!,
    // One unknown cost makes the sum unknown.
    checks: checks.reduce<number | null>(
      (sum, cost) => (sum === null || cost === null ? null : sum + cost),
      0,
    ),
  };
}

// The run's cost to save over row m, from a query parameter. An unknown cost
// replaces a saved one only when the run did more work after that save, such
// as a continuation nobody can price. Usage that is gone says nothing new, so
// the saved cost stays.
export const runCostSql = (cost: string) =>
  `CASE WHEN ${cost}::bigint IS NOT NULL THEN ${cost}::bigint
     WHEN EXISTS(SELECT FROM lux_model_usage u
         WHERE u.owner=m.owner AND u.run_id=m.run_id AND u.updated_at>m.synced_at)
       OR EXISTS(SELECT FROM lux_reservations v
         WHERE v.owner=m.owner AND v.run_id=m.run_id AND v.settled_at>m.synced_at)
     THEN NULL ELSE m.usd_micros END`;

const described = publicPull.extend({
  base: publicPull.shape.base.extend({
    repo: publicPull.shape.base.shape.repo.extend({
      language: z.string().nullish(),
    }),
  }),
  title: z.string().min(1),
  user: z.object({ login: z.string().min(1) }),
});
type Reference = { repository: string; number: number };

// Read without credentials, so a private pull request can't be saved.
async function readPull({ repository, number }: Reference) {
  const name = `${repository}#${number}`;
  const response = await fetch(
    `https://api.github.com/repos/${repository}/pulls/${number}`,
    {
      signal: AbortSignal.timeout(5000),
      cache: "no-store",
      headers: {
        Accept: "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
      },
    },
  ).catch(() => undefined);
  ensure(
    response?.status !== 404,
    `GitHub has no public pull request ${name}.`,
    400,
  );
  ensure(response?.ok, "GitHub didn't answer. Try again in a minute.", 503);
  const pull = described.safeParse(await response.json().catch(() => null));
  ensure(
    pull.success &&
      pull.data.number === number &&
      pull.data.base.repo.full_name.toLowerCase() === repository,
    `Lux couldn't read ${name}.`,
    400,
  );
  const { data } = pull;
  return {
    repository,
    number,
    githubId: data.id,
    updatedAt: data.updated_at,
    language: data.base.repo.language,
    title: data.title.slice(0, 300),
    author: data.user.login,
    state: data.merged_at ? "merged" : data.state,
    openedAt: data.created_at,
    mergedAt: data.merged_at,
  };
}
export type SavedPull = Omit<
  Awaited<ReturnType<typeof readPull>>,
  "state" | "language"
> & {
  state: string;
};

/** Adds a pull request to the ones Lux keeps up to date, and returns its row. */
export async function trackPull(
  store: Pick<PostgresStore, "query">,
  pull: SavedPull,
  discovery: "lux" | "unknown",
) {
  const linked = await store.query(
    `SELECT p.id FROM lux_benchmark_results b JOIN lux_outcome_pulls p ON p.id=b.pull_id
     WHERE coalesce(p.current_repository,p.repository)=$1 AND p.number=$2 AND p.owner<>$3`,
    [pull.repository, pull.number, CATALOG],
  );
  if (linked.rows.length) return linked.rows[0].id as string;
  const key = [CATALOG, pull.repository, pull.number];
  await store.query(
    `INSERT INTO lux_outcome_pulls(owner,repository,number,context,discovery,fix,state,opened_at,merged_at,github_id,updated_at)
     SELECT $1,$2,$3,'unknown',$4,'unknown',$5,$6,$7,$8,$9
     WHERE NOT EXISTS(SELECT FROM lux_outcome_pulls WHERE owner=$1 AND current_repository=$2 AND number=$3)
     ON CONFLICT DO NOTHING`,
    [
      ...key,
      discovery,
      pull.state,
      pull.openedAt,
      pull.mergedAt,
      pull.githubId,
      pull.updatedAt,
    ],
  );
  const { rows } = await store.query(
    `SELECT id FROM lux_outcome_pulls WHERE owner=$1 AND number=$3
       AND coalesce(current_repository,repository)=$2 AND (github_id IS NULL OR github_id=$4)
       ORDER BY id LIMIT 1`,
    [...key, pull.githubId],
  );
  ensure(rows.length, "The linked pull request has changed.", 409);
  // A save may recheck an older import. Never roll back a worker refresh
  // or alter a leased pull while the worker is reading its history.
  await store.query(
    `UPDATE lux_outcome_pulls SET github_id=$2,updated_at=$3,state=$4,opened_at=$5,merged_at=$6,
       pull_etag=NULL,due_at=least(due_at,now())
     WHERE id=$1 AND lease IS NULL AND attempts=0 AND (github_id IS NULL OR github_id=$2)
       AND (updated_at IS NULL OR updated_at<$3) AND (notified_at IS NULL OR notified_at<=$3)
       AND (state IS DISTINCT FROM 'merged' OR $4='merged')`,
    [
      rows[0].id,
      pull.githubId,
      pull.updatedAt,
      pull.state,
      pull.openedAt,
      pull.mergedAt,
    ],
  );
  return rows[0].id as string;
}

// A suggestion submitted by the form is indistinguishable from a manual
// link. Leave blank links for the outcome worker to verify after the mark.
async function readMark(store: PostgresStore, id: string) {
  await openRun(store, id);
  const published: Record<string, string> = {};
  const [marked, saved] = await Promise.all([
    store.query("SELECT FROM lux_benchmark_runs WHERE run_id=$1", [id]),
    store.query(
      `SELECT b.finding_id,b.result,coalesce(p.current_repository,p.repository)||'#'||p.number AS pull
       FROM lux_benchmark_results b LEFT JOIN lux_outcome_pulls p ON p.id=b.pull_id
       WHERE b.run_id=$1 AND b.finding_id IS NOT NULL`,
      [id],
    ),
  ]);
  return {
    marked: marked.rowCount === 1,
    results: saved.rows.map((row) => ({
      findingId: row.finding_id as string,
      result: row.result as BenchmarkResult,
      pull: row.pull as string | null,
    })),
    published,
  };
}
export type BenchmarkMark = Awaited<ReturnType<typeof readMark>>;

// An in-flight claim predates this mark. Invalidate it so the old
// response cannot put the pull back to sleep without checking its body.
export async function wakeBenchmarkLinks(
  benchmarks: PostgresStore,
  owner: string,
  id: string,
  repository: string,
) {
  await benchmarks.query(
    `UPDATE lux_outcome_pulls p SET lease=NULL,urgent=true,history_due=false,pull_etag=NULL,
       due_at=CASE WHEN p.attempts>0 THEN p.due_at ELSE least(p.due_at,now()) END
     FROM lux_outcome_publications l JOIN lux_benchmark_results b
       ON b.run_id=l.discovery_run_id AND b.finding_id=l.finding_id
     WHERE l.owner=$1 AND l.discovery_run_id=$2 AND p.owner=l.owner AND p.id=l.pull_id
       AND p.github_id IS NOT NULL AND p.fix='lux' AND coalesce(p.current_repository,p.repository)=$3
       AND b.pull_id IS NULL AND b.result<>'false_positive'`,
    [owner, id, repository],
  );
}

// Lux never adds back a run that a person removed.
async function removeMark(store: PostgresStore, id: string) {
  const { workspace } = await openRun(store, id);
  const benchmarks = benchmarkStore(store.pool);
  await benchmarks.transaction(async () => {
    await benchmarks.query("DELETE FROM lux_benchmark_runs WHERE run_id=$1", [
      id,
    ]);
    await benchmarks.query(
      `INSERT INTO lux_benchmark_skips(run_id,owner,retry_at) VALUES($1,$2,'infinity')
       ON CONFLICT(run_id) DO UPDATE SET retry_at='infinity'`,
      [id, workspace.owner],
    );
  });
}

async function saveMark(store: PostgresStore, id: string, raw: unknown) {
  const { results, shown } = benchmarkMarkSchema.parse(raw);
  const { workspace, run, repository } = await openRun(store, id);
  const findings = await findingIds(workspace, id);
  const chosen = results.map((item) => item.findingId);
  ensure(
    new Set(chosen).size === chosen.length &&
      chosen.every((finding) => findings.includes(finding)),
    "A finding doesn't belong to this run.",
    400,
  );
  const links = results.flatMap(({ pull }) => pull ?? []);
  ensure(
    new Set(links.map((pull) => `${pull.repository}#${pull.number}`)).size ===
      links.length,
    "Two findings have the same pull request.",
    400,
  );
  ensure(
    links.every((pull) => pull.repository === repository.toLowerCase()),
    `Every pull request has to be in ${repository}.`,
    400,
  );
  // Read before the costs. A check that settles while GitHub answers is newer
  // than this, so the next tick still counts it.
  const at = (await store.pool.query("SELECT now()::text AS at")).rows[0]
    .at as string;
  const [cost, pulls] = await Promise.all([
    costs(workspace, run, findings),
    Promise.all(
      results.map(async ({ pull }) => (pull ? readPull(pull) : undefined)),
    ),
  ]);
  // One save at a time, so two people can't add the same pull request.
  const benchmarks = benchmarkStore(store.pool);
  await benchmarks.transaction(async () => {
    // Access can change while GitHub is answering.
    await requireOperator(store, "edit");
    await openRun(store, id);
    // Nobody chose to leave out a finding the editor never showed. One that
    // is newer than the last sync joins now, because this save moves that time.
    // Read again: one can join while GitHub answers.
    const unseen = shown
      ? (await findingIds(workspace, id)).filter((f) => !shown.includes(f))
      : [];
    const first = !(
      await benchmarks.query("SELECT FROM lux_benchmark_runs WHERE run_id=$1", [
        id,
      ])
    ).rowCount;
    await benchmarks.query(
      `INSERT INTO lux_benchmark_results(run_id,finding_id,result)
       SELECT m.run_id,f.id,'unchecked' FROM lux_benchmark_runs m JOIN lux_records f
         ON f.owner=m.owner AND f.kind='finding' AND f.id=ANY($2::uuid[])
       WHERE m.run_id=$1 AND (f.data->>'createdAt')::timestamptz>m.synced_at
       ON CONFLICT DO NOTHING`,
      [id, unseen],
    );
    await benchmarks.query(
      // Costs Lux saved after these were read are newer, so they stay.
      `INSERT INTO lux_benchmark_runs AS m(run_id,owner,repository,usd_micros,check_usd_micros,language,synced_at)
       VALUES($1,$2,$3,$4,$5,$6,$7::timestamptz) ON CONFLICT(run_id) DO UPDATE SET owner=$2,repository=$3,
         language=coalesce($6,m.language),synced_at=greatest(m.synced_at,$7::timestamptz),
         usd_micros=CASE WHEN m.synced_at>$7::timestamptz THEN m.usd_micros ELSE ${runCostSql("$4")} END,
         check_usd_micros=CASE WHEN m.synced_at>$7::timestamptz THEN m.check_usd_micros ELSE $5::bigint END`,
      [
        id,
        workspace.owner,
        repository.toLowerCase(),
        cost.run,
        cost.checks,
        pulls.find((p) => p?.language)?.language ?? null,
        at,
      ],
    );
    // A first save has no earlier sync to compare with, so every unseen
    // finding joins.
    if (first)
      await benchmarks.query(
        `INSERT INTO lux_benchmark_results(run_id,finding_id,result)
         SELECT $1,unnest($2::uuid[]),'unchecked' ON CONFLICT DO NOTHING`,
        [id, unseen],
      );
    // Keep the verified catalog association separate from the editable mark.
    // A false positive cannot itself carry a pull. Leave out releases the import.
    await benchmarks.query(
      `UPDATE lux_benchmark_results b SET finding_id=NULL,result='unchecked',
         run_id=CASE WHEN p.external_finding=ANY($2::uuid[]) THEN b.run_id END
       FROM lux_outcome_pulls p WHERE b.run_id=$1 AND b.pull_id=p.id
         AND p.external_finding IS NOT NULL AND (b.finding_id=p.external_finding
           OR (b.finding_id IS NULL AND NOT (p.external_finding=ANY($2::uuid[]))))
         AND (p.external_investigation IS NULL OR p.external_investigation=$1)
         AND coalesce(p.current_repository,p.repository)=$3`,
      [id, chosen, repository.toLowerCase()],
    );
    await benchmarks.query(
      `DELETE FROM lux_benchmark_results WHERE run_id=$1 AND finding_id IS NOT NULL
         AND NOT (finding_id=ANY($2::uuid[]))`,
      [id, unseen],
    );
    for (const [index, item] of results.entries()) {
      const pull = pulls[index];
      // An imported pull request has no finding yet. It joins this one.
      const added = await benchmarks.query(
        `INSERT INTO lux_benchmark_results(run_id,finding_id,result,pull_id,title,author)
         VALUES($1,$2,$3,$4,$5,$6) ON CONFLICT(pull_id) DO UPDATE SET
           run_id=$1,finding_id=$2,title=$5,author=$6,
           result=CASE WHEN excluded.result='unchecked' THEN lux_benchmark_results.result ELSE excluded.result END
         WHERE lux_benchmark_results.finding_id IS NULL
           AND (lux_benchmark_results.run_id IS NULL OR lux_benchmark_results.run_id=$1)
         RETURNING id`,
        [
          id,
          item.findingId,
          item.result,
          pull ? await trackPull(benchmarks, pull, "lux") : null,
          pull?.title ?? null,
          pull?.author ?? null,
        ],
      );
      ensure(
        added.rowCount === 1,
        `${pull?.repository}#${pull?.number} already belongs to another run.`,
        409,
      );
    }
    await benchmarks.query("DELETE FROM lux_benchmark_skips WHERE run_id=$1", [
      id,
    ]);
    await wakeBenchmarkLinks(
      benchmarks,
      workspace.owner,
      id,
      repository.toLowerCase(),
    );
  });
}

// Separate from the page's own refresh, so browsing can't stop that.
const admitPullView = (store: PostgresStore) =>
  admitOperationalUsage(
    store,
    `benchmark-pulls:${store.owner}`,
    1,
    120,
    5000,
    "Too many requests. Try again in a minute.",
  );

// The live pull request behind a result. Its description is as untrusted as the
// comments, so tokens and agents don't get it from Lux.
async function pullAPI(
  request: Request,
  store: PostgresStore,
  result: string,
  access?: CustomerAccess,
) {
  ensure(request.method === "GET", "Method not allowed.", 405);
  ensure(!access, "Open this pull request in Admin.", 403);
  await requireOperator(store, "read");
  await admitPullView(store);
  ensure(identityKind() === "clerk", "Not found.", 404);
  const { files } = z
    .strictObject({ files: z.coerce.number().int().min(1).max(150).optional() })
    .parse(Object.fromEntries(new URL(request.url).searchParams));
  const { rows } = await store.query(
    `SELECT coalesce(p.current_repository,p.repository) AS repository,p.number,p.github_id
     FROM lux_benchmark_results b JOIN lux_outcome_pulls p ON p.id=b.pull_id WHERE b.id=$1`,
    [result],
  );
  ensure(rows[0], "Pull request not found.", 404);
  return Response.json(await readBenchmarkPull(store.pool, rows[0], files), {
    headers: { "Cache-Control": "no-store" },
  });
}

// Platform viewers, tokens and agents can't read this text.
async function feedbackAPI(
  request: Request,
  store: PostgresStore,
  result: string,
  access?: CustomerAccess,
) {
  ensure(request.method === "GET", "Method not allowed.", 405);
  ensure(!access, "Read feedback in Admin.", 403);
  await requireOperator(store, "edit");
  await admitPullView(store);
  ensure(identityKind() === "clerk", "Not found.", 404);
  const query = feedbackQuery.parse(
    Object.fromEntries(new URL(request.url).searchParams),
  );
  return Response.json(await readFeedback(store, result, query), {
    headers: { "Cache-Control": "no-store" },
  });
}

export async function benchmarksAPI(
  request: Request,
  store: PostgresStore,
  path: string,
  access?: CustomerAccess,
) {
  const [, result, part] =
    /^\/api\/operator\/benchmarks\/results\/([1-9]\d{0,17})\/(feedback|pull)$/.exec(
      path,
    ) ?? [];
  if (result)
    return (part === "pull" ? pullAPI : feedbackAPI)(
      request,
      store,
      result,
      access,
    );
  const id = path.match(
    /^\/api\/operator\/benchmarks(?:\/([a-f0-9-]{36}))?$/,
  )?.[1];
  if (!id && path !== "/api/operator/benchmarks") return;
  const { method } = request;
  if (id) ensure(z.uuid().safeParse(id).success, "Run not found.", 404);
  ensure(
    method === "GET" || (id && ["PUT", "DELETE"].includes(method)),
    "Method not allowed.",
    405,
  );
  await admitOperator(store, access);
  ensure(identityKind() === "clerk", "Not found.", 404);
  const send = (data: unknown) =>
    Response.json(data, { headers: { "Cache-Control": "no-store" } });
  if (!id) return send(await readBenchmarks(store));
  // Only operators on the run page can change a review.
  ensure(!access, "Mark a benchmark from its run page.", 403);
  await requireOperator(store, "edit");
  if (method === "PUT") await saveMark(store, id, await jsonBody(request));
  else if (method === "DELETE") await removeMark(store, id);
  if (method !== "GET")
    log.info("Benchmark changed", {
      actor: store.owner,
      runId: id,
      removed: method === "DELETE",
    });
  return send(await readMark(store, id));
}

// Only a response for a pull Lux already identified at publication can
// supply a link. The body supplies no workspace, investigation or finding.
export async function linkBenchmark(
  pool: Pool,
  id: string,
  pull: z.infer<typeof publicPull>,
) {
  if (
    !pull.body ||
    !pull.title ||
    !pull.user?.login ||
    pull.body.split("```patch-review").length !== 2
  )
    return;
  const evidence = reviewEvidence(pull.body, pull.head.sha);
  if (!evidence) return;
  const repository = pull.base.repo.full_name.toLowerCase();
  const title = pull.title.slice(0, 300),
    author = pull.user.login;
  const store = benchmarkStore(pool);
  await store.transaction(async () => {
    const { rows } = await store.query(
      `SELECT p.owner,l.run_id,l.discovery_run_id,l.finding_id,r.data,b.id
       FROM lux_outcome_pulls p JOIN lux_outcome_publications l ON l.owner=p.owner AND l.pull_id=p.id
       JOIN lux_benchmark_runs m ON m.owner=l.owner AND m.run_id=l.discovery_run_id
       JOIN lux_benchmark_results b ON b.run_id=m.run_id AND b.finding_id=l.finding_id
       JOIN lux_records r ON r.owner=m.owner AND r.kind='run' AND r.id=m.run_id
       JOIN lux_records f ON f.owner=l.owner AND f.kind='finding' AND f.id=l.finding_id
       WHERE p.id=$1 AND p.github_id=$2 AND p.number=$3 AND p.head_sha=$4 AND l.commit_sha=$4
         AND coalesce(p.current_repository,p.repository)=$5 AND m.repository=$5 AND f.data->>'runId'=m.run_id::text
         AND p.updated_at=$6 AND b.pull_id IS NULL AND b.result<>'false_positive'
       FOR UPDATE OF b,p`,
      [id, pull.id, pull.number, pull.head.sha, repository, pull.updated_at],
    );
    if (rows.length !== 1) return;
    const row = rows[0];
    if (
      !eligibleInvestigation(row.data) ||
      row.data.investigation.repository?.toLowerCase() !== repository
    )
      return;
    const publication = (
      await reviewPublications(
        { owner: row.owner, query: store.query.bind(store) },
        repository,
        [pull.number],
      )
    ).get(pull.number);
    if (
      !publication ||
      !matchesPublication(publication, pull) ||
      publication.run_id !== row.run_id ||
      publication.finding_id !== row.finding_id
    )
      return;
    for (const phase of ["before", "after"] as const) {
      const path = repairEvidencePath(row.run_id, phase, evidence.kind);
      if (
        !evidence[phase].endsWith("/" + path) ||
        evidence[phase].toLowerCase() !==
          `https://raw.githubusercontent.com/${repository}/${pull.head.sha}/${path}`
      )
        return;
    }
    await store.query(
      `UPDATE lux_benchmark_results SET pull_id=$2,title=$3,author=$4 WHERE id=$1
       AND NOT EXISTS(
         SELECT FROM lux_benchmark_results other JOIN lux_outcome_pulls linked ON linked.id=other.pull_id
         WHERE linked.github_id=$5 OR (coalesce(linked.current_repository,linked.repository)=$6 AND linked.number=$7)
       )`,
      [row.id, id, title, author, pull.id, repository, pull.number],
    );
  });
}
