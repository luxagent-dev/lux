import { randomUUID } from "node:crypto";
import type { Pool } from "pg";
import { publicPull, timeline } from "./outcome-github.ts";
import { githubLimit } from "./github-limit.ts";

// One shared anonymous request budget, even across dispatcher restarts.
// Reserve before I/O. Crashes consume a slot and the lease expires on its own.
export const outcomeDueSql = `SELECT greatest((SELECT resume_at FROM lux_outcome_budget),p.due_at)
 FROM (SELECT due_at FROM lux_outcome_pulls ORDER BY due_at,id LIMIT 1) p`;
type Work = {
  id: string;
  repository: string;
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
  attempts: number;
};
async function claim(pool: Pool) {
  return (
    await pool.query<Work>(
      `
 WITH candidate AS (
  SELECT id FROM lux_outcome_pulls WHERE due_at<=now()
  ORDER BY due_at,id LIMIT 1 FOR UPDATE SKIP LOCKED
 ), budget AS (
  UPDATE lux_outcome_budget SET
    window_start=CASE WHEN window_start<=now()-interval '1 hour' THEN now() ELSE window_start END,
    requests=CASE WHEN window_start<=now()-interval '1 hour' THEN 1 ELSE requests+1 END,
    resume_at=CASE WHEN requests>=47 AND window_start>now()-interval '1 hour'
      THEN window_start+interval '1 hour' ELSE now() END
  WHERE resume_at<=now() AND EXISTS(SELECT FROM candidate) RETURNING singleton
 )
 UPDATE lux_outcome_pulls p SET lease=$1,due_at=now()+interval '2 minutes'
 FROM candidate,budget WHERE p.id=candidate.id RETURNING p.*`,
      [randomUUID()],
    )
  ).rows[0];
}

async function pause(pool: Pool, response: Response) {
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
    `UPDATE lux_outcome_budget SET resume_at=greatest(resume_at,now()+$1*interval '1 second')`,
    [Math.ceil(Math.max(60, seconds || 0, reset || 0))],
  );
}

async function readPage(response: Response): Promise<unknown> {
  const reader = response.body?.getReader();
  if (!reader) throw new Error("Missing page.");
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  for (;;) {
    const chunk = await reader.read();
    if (chunk.done) break;
    bytes += chunk.value.length;
    if (bytes > 8000000) {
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
  const tag = history ? work.timeline_etag : work.pull_etag;
  const response = await request(
    `https://api.github.com/repos/${work.repository}/${path}`,
    {
      signal: AbortSignal.timeout(
        Math.max(1, Math.min(5000, deadline - Date.now())),
      ),
      redirect: "error",
      cache: "no-store",
      headers: {
        Accept: "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
        ...(tag ? { "If-None-Match": tag } : {}),
      },
    },
  );
  await pause(pool, response);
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
      page=page+$3::int,timeline_etag=$4,history_due=$5,
      due_at=now()+CASE WHEN $5 THEN interval '0' WHEN state='open' THEN interval '12 hours'
        WHEN state='closed' THEN interval '7 days' ELSE interval '30 days' END
      WHERE id=$1 AND lease=$2 RETURNING id
    )
    INSERT INTO lux_outcome_decisions(pull_id,evidence,kind,occurred_at,revision)
    SELECT current.id,d.evidence,d.kind,d.occurred_at,d.revision FROM current,
     jsonb_to_recordset($6::jsonb) AS d(evidence text,kind text,occurred_at timestamptz,revision text)
    ON CONFLICT DO NOTHING`,
      [
        work.id,
        work.lease,
        more ? 1 : 0,
        more ? null : etag,
        more,
        JSON.stringify(decisions),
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
    await pool.query(
      "UPDATE lux_outcome_pulls SET lease=NULL,attempts=0,due_at=now(),history_due=true WHERE id=$1 AND lease=$2",
      [work.id, work.lease],
    );
    return;
  }
  const pull = publicPull.parse(await readPage(response));
  if (
    pull.number !== work.number ||
    pull.base.repo.full_name.toLowerCase() !== work.repository ||
    (work.github_id && work.github_id !== String(pull.id)) ||
    (work.notified_at &&
      Date.parse(pull.updated_at) < work.notified_at.getTime()) ||
    (work.updated_at &&
      Date.parse(pull.updated_at) < work.updated_at.getTime()) ||
    (work.state === "merged" && !pull.merged_at)
  )
    throw new Error("Stale or mismatched pull.");
  await pool.query(
    `UPDATE lux_outcome_pulls SET github_id=$3,state=$4,opened_at=$5,updated_at=$6,
   closed_at=$7,merged_at=$8,head_sha=$9,merge_sha=$10,pull_etag=$11,history_due=true,
   due_at=now(),lease=NULL,attempts=0 WHERE id=$1 AND lease=$2`,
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
    ],
  );
}

export async function refreshOutcomes(
  pool: Pool,
  deadline: number,
  request = fetch,
) {
  for (let i = 0; i < 4 && Date.now() < deadline; i++) {
    const work = await claim(pool);
    if (!work) break;
    try {
      await refresh(pool, work, deadline, request);
    } catch {
      // Responses and parser errors can contain repository content.
      await pool.query(
        `UPDATE lux_outcome_pulls SET lease=NULL,attempts=attempts+1,
     due_at=now()+least(interval '24 hours',interval '5 minutes'*power(2,least(attempts,9)))
     WHERE id=$1 AND lease=$2`,
        [work.id, work.lease],
      );
    }
  }
}
