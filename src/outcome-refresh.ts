import { linkBenchmark } from "./benchmarks.ts";
import { randomUUID } from "node:crypto";
import type { Pool } from "pg";
import { publicPull, timeline } from "./outcome-github.ts";
import { githubLimit } from "./github-limit.ts";

import { isOperator } from "./operator-access.ts";
import { PostgresStore } from "./postgres.ts";
import { userAccessToken } from "./github-deployments.ts";
import { claimTogether } from "./settled.ts";
import {
  batchQuery,
  batchItem,
  batchResponse,
  graphLimit,
} from "./outcome-batch.ts";

// Include previously linked pulls even when their ordinary check is days away.
// Align batches with the minute cron. Spread anonymous checks over two minutes
// per open pull, leaving room for timeline pages and other outcome work.
function benchmarkSchedule(batch: boolean) {
  return `SELECT p.id,p.checked_at, coalesce(date_trunc('minute',p.checked_at)
    + ${batch ? "interval '1 minute'" : "interval '2 minutes' * count(*) OVER ()"},now()) AS due_at
    FROM lux_benchmark_results b JOIN lux_outcome_pulls p ON p.id=b.pull_id
    WHERE p.state='open' AND p.attempts=0 AND p.lease IS NULL
      AND NOT p.history_due AND p.timeline_cursor IS NULL AND p.redirect_id IS NULL`;
}

// Only one mode runs. Anonymous REST gets 48 slots/hour, an explicitly
// selected operator connection gets one GraphQL batch per minute.
// Reserve before I/O. Crashes consume a slot and the lease expires on its own.
// Routine future polls can wait for the next existing wake (at most six
// hours). Keep draining a due backlog and honor retries and lost leases.
export const outcomeDueSql =
  () => `SELECT greatest((SELECT resume_at FROM lux_outcome_budget),p.due_at)
 FROM (
   (SELECT due_at FROM lux_outcome_pulls WHERE due_at<=now() ORDER BY due_at,id LIMIT 1)
   UNION ALL
   (SELECT due_at FROM lux_outcome_pulls WHERE urgent OR attempts>0 OR lease IS NOT NULL ORDER BY due_at,id LIMIT 1)
   UNION ALL
   (SELECT due_at FROM (${benchmarkSchedule(!!process.env.LUX_OUTCOME_GITHUB_CONNECTION)}) scheduled ORDER BY due_at LIMIT 1)
 ) p`;
type Work = {
  id: string;
  repository: string;
  redirect_id: string | null;
  number: number;
  github_id: string | null;
  updated_at: Date | null;
  notified_at: Date | null;
  state: string | null;
  lease: string;
  history_due: boolean;
  page: number;
  timeline_etag: string | null;
  pull_etag: string | null;
  timeline_cursor: string | null;
  urgent: boolean;
  history_checked_at: Date | null;
  benchmark: boolean;
};
// Half the slots favor signed notifications. The rest always take the
// oldest due work, even under continuous webhook traffic. Empty slots spill
// over. Page continuations go to the back of the queue.
async function claim(pool: Pool, batch: boolean) {
  return (
    await pool.query<Work>(
      `
 WITH priority AS MATERIALIZED (
  SELECT id FROM lux_outcome_pulls WHERE urgent AND due_at<=now()
  ORDER BY due_at,id LIMIT (CASE WHEN $2 THEN 12 WHEN (SELECT requests%2 FROM lux_outcome_budget)=0 THEN 1 ELSE 0 END)
  FOR UPDATE SKIP LOCKED
 ), oldest AS (
  SELECT id FROM lux_outcome_pulls WHERE due_at<=now() AND id NOT IN (SELECT id FROM priority)
  ORDER BY due_at,id LIMIT ((CASE WHEN $2 THEN 25 ELSE 1 END)-(SELECT count(*) FROM priority))
  FOR UPDATE SKIP LOCKED
 ), candidate AS (SELECT id FROM priority UNION ALL SELECT id FROM oldest),
 budget AS (
  UPDATE lux_outcome_budget SET
    window_start=CASE WHEN NOT $2 AND window_start<=now()-interval '1 hour' THEN now() ELSE window_start END,
    requests=CASE WHEN $2 THEN requests WHEN window_start<=now()-interval '1 hour' THEN 1 ELSE requests+1 END,
    resume_at=CASE WHEN $2 THEN date_trunc('minute',now())+interval '1 minute'
      WHEN requests>=47 AND window_start>now()-interval '1 hour' THEN window_start+interval '1 hour' ELSE now() END
  WHERE resume_at<=now() AND EXISTS(SELECT FROM candidate) RETURNING singleton
 )
 UPDATE lux_outcome_pulls p SET lease=$1,due_at=now()+interval '2 minutes'
 FROM candidate,budget WHERE p.id=candidate.id RETURNING p.id,coalesce(p.current_repository,p.repository) AS repository,p.redirect_id,p.number,p.github_id,p.updated_at,p.notified_at,p.state,p.lease,p.history_due,p.page,p.timeline_etag,p.pull_etag,p.timeline_cursor,p.urgent,p.history_checked_at,
  p.github_id IS NOT NULL AND p.fix='lux' AND EXISTS(
    SELECT FROM lux_outcome_publications l JOIN lux_benchmark_runs m ON m.owner=l.owner AND m.run_id=l.discovery_run_id
    JOIN lux_benchmark_results b ON b.run_id=m.run_id AND b.finding_id=l.finding_id
    WHERE l.owner=p.owner AND l.pull_id=p.id AND m.repository=coalesce(p.current_repository,p.repository)
      AND b.pull_id IS NULL AND b.result<>'false_positive'
  ) AS benchmark`,
      [randomUUID(), batch],
    )
  ).rows;
}

const interval = (
  prefix: "" | "d." = "",
) => `CASE WHEN ${prefix}state='merged' THEN interval '30 days'
 WHEN ${prefix}state='closed' THEN interval '7 days'
 WHEN ${prefix}updated_at<now()-interval '30 days' THEN interval '3 days'
 WHEN ${prefix}updated_at<now()-interval '7 days' THEN interval '1 day'
 ELSE interval '12 hours' END`;

export async function pauseOutcomes(pool: Pool, response: Response) {
  const headers = response.headers;
  if (
    !githubLimit(response) &&
    response.status !== 403 &&
    headers.get("x-ratelimit-remaining") !== "0" &&
    !headers.has("retry-after")
  )
    return;
  const after = headers.get("retry-after") || "0";
  const seconds = Number.isFinite(Number(after))
    ? Number(after)
    : (Date.parse(after) - Date.now()) / 1000;
  const reset =
    headers.get("x-ratelimit-remaining") === "0"
      ? Number(headers.get("x-ratelimit-reset")) - Date.now() / 1000
      : 0;
  await pool.query(
    `UPDATE lux_outcome_budget SET last_error='rate_limit',resume_at=greatest(resume_at,now()+$1*interval '1 second')`,
    [Math.ceil(Math.max(60, seconds || 0, reset || 0))],
  );
}

export async function readPage(
  response: Response,
  limit = 8000000,
): Promise<unknown> {
  const reader = response.body?.getReader();
  if (!reader) throw new Error("Missing page.");
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  for (;;) {
    const chunk = await reader.read();
    if (chunk.done) break;
    bytes += chunk.value.length;
    if (bytes > limit) {
      await reader.cancel();
      throw new Error("Large page.");
    }
    chunks.push(chunk.value);
  }
  return JSON.parse(Buffer.concat(chunks).toString());
}
async function refresh(
  pool: Pool,
  work: Work,
  deadline: number,
  request: typeof fetch,
) {
  const history = work.history_due;
  const path = history
    ? `issues/${work.number}/timeline?per_page=100&page=${work.page}`
    : `pulls/${work.number}`;
  const tag =
    work.redirect_id || (work.benchmark && !history)
      ? null
      : history
        ? work.timeline_etag
        : work.pull_etag;
  const root = work.redirect_id
    ? "repositories/" + work.redirect_id
    : "repos/" + work.repository;
  const response = await request(`https://api.github.com/${root}/${path}`, {
    signal: AbortSignal.timeout(
      Math.max(1, Math.min(5000, deadline - Date.now())),
    ),
    redirect: "manual",
    cache: "no-store",
    headers: {
      Accept: "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
      ...(tag ? { "If-None-Match": tag } : {}),
    },
  });
  await pauseOutcomes(pool, response);
  if (response.status === 301 && !work.redirect_id) {
    // Never follow a supplied URL. Reserve a new request for the numeric API
    // path, then verify the immutable pull ID and public base before adopting a name.
    await response.body?.cancel();
    const target = new URL(
      response.headers.get("location") || "",
      "https://api.github.com",
    );
    const match =
      /^\/repositories\/([1-9]\d{0,15})\/(?:pulls|issues)\/(\d+)(?:\/timeline)?$/.exec(
        target.pathname,
      );
    if (
      target.origin !== "https://api.github.com" ||
      !match ||
      Number(match[2]) !== work.number
    )
      throw new Error("Unknown redirect.");
    await pool.query(
      "UPDATE lux_outcome_pulls SET redirect_id=$3,lease=NULL,history_due=false,page=1,due_at=now() WHERE id=$1 AND lease=$2",
      [work.id, work.lease, match[1]],
    );
    return;
  }
  const unchanged = response.status === 304 && !!tag;
  if (!response.ok && !unchanged) {
    await response.body?.cancel();
    throw new Error("Pull refresh failed.");
  }
  const etag = unchanged ? tag : response.headers.get("etag")?.slice(0, 256);
  if (history) {
    const decisions = unchanged ? [] : timeline(await readPage(response));
    const more =
      !unchanged && /rel="next"/.test(response.headers.get("link") || "");
    await pool.query(
      `WITH current AS (
    UPDATE lux_outcome_pulls SET lease=NULL,attempts=0,checked_at=now(),
      history_checked_at=now(),urgent=notified_at IS DISTINCT FROM $7::timestamptz OR coalesce(notified_at>$3::timestamptz,false),
      page=CASE WHEN $5 THEN page+1 ELSE 1 END,timeline_etag=CASE WHEN page=1 AND NOT $5 THEN $4 ELSE NULL END,history_due=$5,
      due_at=now()+CASE WHEN $5 OR notified_at>$3::timestamptz OR notified_at IS DISTINCT FROM $7::timestamptz THEN interval '0' ELSE ${interval()} END
      WHERE id=$1 AND lease=$2 RETURNING id
    )
    INSERT INTO lux_outcome_decisions(pull_id,evidence,kind,occurred_at,revision)
    SELECT current.id,d.evidence,d.kind,d.occurred_at,d.revision FROM current,
     jsonb_to_recordset($6::jsonb) AS d(evidence text,kind text,occurred_at timestamptz,revision text)
    ON CONFLICT DO NOTHING`,
      [
        work.id,
        work.lease,
        work.updated_at,
        more ? null : etag,
        more,
        JSON.stringify(decisions),
        work.notified_at,
      ],
    );
    return;
  }
  if (unchanged) {
    if (
      work.notified_at &&
      (!work.updated_at || work.notified_at > work.updated_at)
    )
      throw new Error("Waiting for GitHub.");
    if (
      !work.urgent &&
      work.history_checked_at &&
      Date.now() - work.history_checked_at.getTime() < 7 * 86400000
    ) {
      await pool.query(
        `UPDATE lux_outcome_pulls SET lease=NULL,attempts=0,checked_at=now(),due_at=CASE WHEN urgent THEN now() ELSE now()+${interval()} END WHERE id=$1 AND lease=$2`,
        [work.id, work.lease],
      );
      return;
    }
    await pool.query(
      "UPDATE lux_outcome_pulls SET lease=NULL,attempts=0,due_at=now(),history_due=true WHERE id=$1 AND lease=$2",
      [work.id, work.lease],
    );
    return;
  }
  const pull = publicPull.parse(await readPage(response));
  if (!work.github_id) {
    const base = pull.base.repo;
    if (
      work.redirect_id
        ? String(base.id) !== work.redirect_id
        : base.full_name.toLowerCase() !== work.repository
    )
      throw new Error("Mismatched pull base.");
  }
  validate(work, pull);
  const saved = await pool.query(
    `UPDATE lux_outcome_pulls SET current_repository=$12,redirect_id=NULL,github_id=$3,state=$4,opened_at=$5,updated_at=$6,
   closed_at=$7,merged_at=$8,head_sha=$9,merge_sha=$10,pull_etag=$11,history_due=NOT $13,
   due_at=CASE WHEN $13 THEN due_at ELSE now() END,lease=CASE WHEN $13 THEN lease END,attempts=0 WHERE id=$1 AND lease=$2`,
    [
      work.id,
      work.lease,
      pull.id,
      pull.merged_at ? "merged" : pull.state,
      pull.created_at,
      pull.updated_at,
      pull.closed_at,
      pull.merged_at,
      pull.head.sha,
      pull.merged_at ? pull.merge_commit_sha : null,
      etag,
      pull.base.repo.full_name.toLowerCase(),
      work.benchmark,
    ],
  );
  if (saved.rowCount && work.benchmark)
    await finishLink(pool, work.id, work.lease, pull, false);
}

function validate(work: Work, pull: ReturnType<typeof publicPull.parse>) {
  if (
    pull.number !== work.number ||
    (work.github_id && work.github_id !== String(pull.id)) ||
    (work.notified_at &&
      Date.parse(pull.updated_at) < work.notified_at.getTime()) ||
    (work.updated_at &&
      Date.parse(pull.updated_at) < work.updated_at.getTime()) ||
    (work.state === "merged" && !pull.merged_at)
  )
    throw new Error("Stale or mismatched pull.");
}

async function retry(pool: Pool, lease: string, ids: string[]) {
  if (!ids.length) return;
  await pool.query(
    `UPDATE lux_outcome_pulls SET lease=NULL,attempts=attempts+1,timeline_cursor=NULL,
 due_at=now()+least(interval '24 hours',interval '5 minutes'*power(2,least(attempts,9)))
 WHERE id=ANY($1::bigint[]) AND lease=$2`,
    [ids, lease],
  );
}

// Keep the short claim until linking finishes. A crash then leaves a
// reclaimable pull, and a failed link retries the body before REST history.
async function finishLink(
  pool: Pool,
  id: string,
  lease: string,
  pull: ReturnType<typeof publicPull.parse>,
  batch: boolean,
) {
  try {
    await linkBenchmark(pool, id, pull);
  } catch {
    await retry(pool, lease, [id]);
    return;
  }
  await pool.query(
    `UPDATE lux_outcome_pulls SET lease=NULL,history_due=NOT $3,
      due_at=now()+CASE WHEN NOT $3 OR urgent OR timeline_cursor IS NOT NULL THEN interval '0' ELSE ${interval()} END
      WHERE id=$1 AND lease=$2`,
    [id, lease, batch],
  );
}

async function refreshBatch(
  pool: Pool,
  work: Work[],
  deadline: number,
  request: typeof fetch,
  connection: string,
) {
  const lease = work[0]!.lease;
  let failure = "connection";
  try {
    const [owner, installation, extra] = connection.split("/");
    if (
      !owner ||
      !installation ||
      !/^[1-9]\d*$/.test(installation) ||
      !Number.isSafeInteger(Number(installation)) ||
      extra !== undefined
    )
      throw new Error("Select one operator connection.");
    const signal = AbortSignal.timeout(
      Math.max(1, Math.min(5000, deadline - Date.now())),
    );
    const store = new PostgresStore(owner, pool);
    if (!(await isOperator(store))) throw new Error("Inactive operator.");
    const token = await userAccessToken(store, Number(installation), signal);
    failure = "request";
    const response = await request("https://api.github.com/graphql", {
      method: "POST",
      redirect: "error",
      cache: "no-store",
      signal,
      headers: {
        Authorization: "Bearer " + token,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(batchQuery(work)),
    });
    await pauseOutcomes(pool, response);
    if (!response.ok) {
      await response.body?.cancel();
      failure =
        response.status === 401
          ? "connection"
          : response.status === 429 || response.status === 403
            ? "rate_limit"
            : "request";
      throw new Error("Batch unavailable.");
    }
    const result = batchResponse.parse(await readPage(response));
    const limit = graphLimit.safeParse(result.data?.rateLimit);
    if (result.errors?.some((e) => e.type === "RATE_LIMITED"))
      failure = "rate_limit";
    if (
      !limit.success ||
      !result.data ||
      result.errors?.some((e) => !e.path?.length)
    )
      throw new Error("Missing batch.");
    await pool.query(
      `UPDATE lux_outcome_budget SET graph_remaining=$1,graph_reset_at=$2,
    last_error=CASE WHEN $1<=500 THEN 'rate_limit' END,
    resume_at=CASE WHEN $1<=500 THEN greatest(resume_at,$2) ELSE resume_at END`,
      [limit.data.remaining, limit.data.resetAt],
    );
    const candidates = new Map<string, ReturnType<typeof publicPull.parse>>();
    const records = [],
      failed: string[] = [];
    for (const [i, row] of work.entries()) {
      try {
        if (result.errors?.some((e) => e.path?.[0] === "p" + i))
          throw new Error("Partial result.");
        const { pull, decisions, more, cursor } = batchItem(
          result.data["p" + i],
        );
        validate(row, pull);
        if (row.benchmark && pull.body) candidates.set(row.id, pull);
        records.push({
          id: row.id,
          linking: candidates.has(row.id),
          github_id: pull.id,
          repository: pull.base.repo.full_name.toLowerCase(),
          state: pull.merged_at ? "merged" : pull.state,
          opened_at: pull.created_at,
          updated_at: pull.updated_at,
          closed_at: pull.closed_at,
          merged_at: pull.merged_at,
          head_sha: pull.head.sha,
          merge_sha: pull.merged_at ? pull.merge_commit_sha : null,
          cursor: more ? cursor : null,
          more,
          decisions,
          notice: row.notified_at,
        });
      } catch {
        failed.push(row.id);
      }
    }
    // A rename can make two catalog URLs resolve to the same pull. Keep
    // the existing binding, or the oldest row per owner on first lookup.
    const payload = JSON.stringify(records);
    const save = () =>
      pool.query<{ id: string }>(
        `WITH input AS (
   SELECT * FROM jsonb_to_recordset($1::jsonb) AS d(id bigint,linking boolean,github_id bigint,repository text,state text,opened_at timestamptz,updated_at timestamptz,closed_at timestamptz,merged_at timestamptz,head_sha text,merge_sha text,cursor text,more boolean,decisions jsonb,notice timestamptz)
  ), eligible AS (
    SELECT DISTINCT ON (p.owner,d.github_id) d.*
    FROM input d JOIN lux_outcome_pulls p ON p.id=d.id AND p.lease=$2
    WHERE NOT EXISTS (
      SELECT FROM lux_outcome_pulls other WHERE other.owner=p.owner
        AND other.github_id=d.github_id AND other.id<>p.id
    )
    ORDER BY p.owner,d.github_id,d.id
  ), saved AS (
    UPDATE lux_outcome_pulls p SET current_repository=d.repository,redirect_id=NULL,github_id=d.github_id,state=d.state,opened_at=d.opened_at,
      updated_at=d.updated_at,closed_at=d.closed_at,merged_at=d.merged_at,head_sha=d.head_sha,merge_sha=d.merge_sha,
      checked_at=now(),timeline_cursor=d.cursor,history_due=false,attempts=0,lease=CASE WHEN d.linking THEN p.lease END,
      pull_etag=NULL,timeline_etag=NULL,page=1,urgent=p.notified_at IS DISTINCT FROM d.notice,
      due_at=CASE WHEN d.linking THEN p.due_at ELSE now()+CASE WHEN d.more OR p.notified_at IS DISTINCT FROM d.notice THEN interval '0' ELSE ${interval("d.")} END END
    FROM eligible d WHERE p.id=d.id AND p.lease=$2 RETURNING p.id,d.decisions
  ), recorded AS (
  INSERT INTO lux_outcome_decisions(pull_id,evidence,kind,occurred_at,revision)
    SELECT s.id,e.evidence,e.kind,e.occurred_at,e.revision FROM saved s,
     jsonb_to_recordset(s.decisions) AS e(evidence text,kind text,occurred_at timestamptz,revision text)
    ON CONFLICT DO NOTHING
  )
  SELECT id FROM input EXCEPT SELECT id FROM saved`,
        [payload, lease],
      );
    const skipped = await save().catch((error: unknown) => {
      // A concurrent publication may have claimed the ID after our snapshot.
      if ((error as { code?: string }).code !== "23505") throw error;
      return save();
    });
    await retry(pool, lease, failed.concat(skipped.rows.map((row) => row.id)));
    for (const { id } of skipped.rows) candidates.delete(id);
    for (const [id, pull] of candidates)
      await finishLink(pool, id, lease, pull, true);
  } catch {
    await pool.query(
      `UPDATE lux_outcome_budget SET last_error=$1,resume_at=greatest(resume_at,now()+interval '5 minutes')`,
      [failure],
    );
    await retry(
      pool,
      lease,
      work.map((row) => row.id),
    );
  }
}
export async function refreshOutcomes(
  pool: Pool,
  deadline: number,
  request = fetch,
) {
  const connection = process.env.LUX_OUTCOME_GITHUB_CONNECTION;
  if (Date.now() >= deadline) return;
  // Move only eligible rows into the existing queue. Concurrent dispatchers
  // still compete for the same leases, notification priority and budget.
  await pool.query(`UPDATE lux_outcome_pulls p SET due_at=s.due_at
    FROM (${benchmarkSchedule(!!connection)}) s
    WHERE p.id=s.id AND s.due_at<=now() AND p.due_at>now()
      AND p.lease IS NULL AND p.attempts=0 AND p.state='open'
      AND p.checked_at IS NOT DISTINCT FROM s.checked_at`);
  if (connection && Date.now() < deadline) {
    const work = await claim(pool, true);
    if (work.length)
      await refreshBatch(pool, work, deadline, request, connection);
    return;
  }
  // Each request is for another pull request. One can be due again when its
  // request ends, so the group makes the next claim wait for it.
  await claimTogether(
    4,
    async () =>
      Date.now() < deadline ? (await claim(pool, false))[0] : undefined,
    async (work) => {
      try {
        await refresh(pool, work, deadline, request);
      } catch {
        await retry(pool, work.lease, [work.id]);
      }
    },
    { group: (work) => work.id },
  );
}
