import { randomUUID } from "node:crypto";
import type { Pool } from "pg";
import * as z from "zod";
import { ensure } from "./domain.ts";
import { userAccessToken } from "./github-deployments.ts";
import { githubLimit } from "./github-limit.ts";
import { isOperator } from "./operator-access.ts";
import { publicPull } from "./outcome-github.ts";
import { readPage } from "./outcome-refresh.ts";
import { PostgresStore } from "./postgres.ts";

// Copies the discussion of each linked pull request from GitHub. The text is
// untrusted: errors here never carry it, and no caller logs or interprets it.
// It reads lux_outcome_pulls and never writes it, so it can't change a verdict.

const stages = ["comment", "review", "inline"] as const;
type Kind = (typeof stages)[number];

const id = z.number().int().positive();
const time = z.iso.datetime({ offset: true });
// PostgreSQL can't hold a NUL or half of a surrogate pair. UTF-8 replaces the half.
const storable = (value: string) =>
  Buffer.from(value.replaceAll("\0", "")).toString();
const text = z
  .string()
  .nullish()
  .transform((value) => storable(value ?? ""));
const shared = {
  id,
  body: text,
  user: z.object({ login: z.string(), type: z.string() }).nullish(),
  author_association: z.string().nullish(),
  performed_via_github_app: z.object({ slug: z.string() }).nullish(),
};
const comment = z.object({ ...shared, created_at: time, updated_at: time });
const inline = comment.extend({
  commit_id: z.string().nullish(),
  original_commit_id: z.string().nullish(),
  pull_request_review_id: id.nullish(),
  in_reply_to_id: id.nullish(),
  path: z.string(),
  line: z.number().int().nullish(),
  original_line: z.number().int().nullish(),
  side: z.enum(["LEFT", "RIGHT"]).nullish(),
});
const review = z.object({
  ...shared,
  state: z.string().toLowerCase(),
  submitted_at: time.nullish(),
  commit_id: z.string().nullish(),
});

const author = (item: z.infer<typeof comment> | z.infer<typeof review>) => ({
  github_id: item.id,
  body: item.body,
  author: item.user?.login ?? null,
  account_type: item.user?.type ?? null,
  app: item.performed_via_github_app?.slug ?? null,
  association: item.author_association?.toLowerCase() ?? null,
  // A person can also post through an app, so an app alone proves nothing.
  origin: item.user?.type === "Bot" ? "automated" : "unknown",
});
const edited = (item: z.infer<typeof comment>) =>
  Date.parse(item.updated_at) > Date.parse(item.created_at)
    ? item.updated_at
    : null;

export function feedbackRows(kind: Kind, input: unknown) {
  const page = z.array(z.unknown()).max(100).parse(input);
  if (kind === "comment")
    return page.map((raw) => {
      const item = comment.parse(raw);
      return {
        ...author(item),
        created_at: item.created_at,
        edited_at: edited(item),
      };
    });
  if (kind === "inline")
    return page.map((raw) => {
      const item = inline.parse(raw);
      return {
        ...author(item),
        created_at: item.created_at,
        edited_at: edited(item),
        // GitHub moves line and commit_id with later pushes. The original
        // pair still points at the code the comment is about.
        ...(item.original_commit_id && item.original_line
          ? { commit_sha: item.original_commit_id, line: item.original_line }
          : { commit_sha: item.commit_id, line: item.line }),
        side: item.side,
        review_id: item.pull_request_review_id,
        reply_to: item.in_reply_to_id,
        path: storable(item.path),
      };
    });
  return page.flatMap((raw) => {
    const item = review.parse(raw);
    // GitHub shows an unsent review only to its author, who may be the
    // operator whose connection Lux uses. It isn't public.
    if (item.state === "pending" || !item.submitted_at) return [];
    return [
      {
        ...author(item),
        created_at: item.submitted_at,
        commit_sha: item.commit_id,
        review_state: item.state,
      },
    ];
  });
}

type Work = {
  pull_id: string;
  lease: string;
  stage: "pull" | Kind;
  page: number;
  repository_id: string | null;
  repository: string;
  number: number;
  github_id: string | null;
};

// The pull request that met a limit waits until the limit ends, and until then
// nothing else is read either, whatever became due in the meantime.
const limited = `EXISTS(SELECT FROM lux_benchmark_feedback_pulls w
  WHERE w.last_error='rate_limit' AND w.lease IS NULL AND w.due_at>now())`;

// Due work, retries and lost leases wake an idle database, once any limit has
// ended. Routine later checks wait for the next wake, like other outcome checks.
export const feedbackDueSql = () =>
  `SELECT greatest(min(due_at),
     (SELECT max(w.due_at) FROM lux_benchmark_feedback_pulls w
      WHERE w.last_error='rate_limit' AND w.lease IS NULL AND w.due_at>now())
     ${process.env.LUX_OUTCOME_GITHUB_CONNECTION ? "" : ",(SELECT resume_at FROM lux_outcome_budget)"})
   FROM lux_benchmark_feedback_pulls WHERE due_at<=now() OR attempts>0 OR lease IS NOT NULL
   HAVING count(*)>0`;

const linked = `EXISTS(SELECT FROM lux_benchmark_results b WHERE b.pull_id=f.pull_id)`;

async function prepare(pool: Pool) {
  // An unlinked pull request is no longer a benchmark, so its feedback goes.
  await pool.query(
    `DELETE FROM lux_benchmark_feedback_pulls f WHERE NOT ${linked}`,
  );
  await pool.query(
    `DELETE FROM lux_benchmark_feedback i USING lux_benchmark_feedback_pulls f
     WHERE i.pull_id=f.pull_id AND f.unavailable_at<now()-interval '30 days'`,
  );
  // GitHub moves updated_at for a new comment or review. A pull request that
  // waits for a limit keeps waiting.
  await pool.query(
    `UPDATE lux_benchmark_feedback_pulls f SET due_at=now() FROM lux_outcome_pulls p
     WHERE p.id=f.pull_id AND f.due_at>now() AND f.lease IS NULL AND f.attempts=0
       AND f.last_error IS DISTINCT FROM 'rate_limit'
       AND f.unavailable_at IS NULL AND p.updated_at>f.saved_updated_at`,
  );
}

// Without a connection, each request takes one of the 48 anonymous slots an hour
// that outcome checks also use. A crash still spends its slot.
async function claim(pool: Pool, anonymous: boolean) {
  const { rows } = await pool.query<Work>(
    `WITH candidate AS (
       SELECT pull_id FROM lux_benchmark_feedback_pulls WHERE due_at<=now() AND NOT ${limited}
       ORDER BY due_at,pull_id LIMIT 1 FOR UPDATE SKIP LOCKED
     ), budget AS (
       UPDATE lux_outcome_budget SET
         window_start=CASE WHEN window_start<=now()-interval '1 hour' THEN now() ELSE window_start END,
         requests=CASE WHEN window_start<=now()-interval '1 hour' THEN 1 ELSE requests+1 END,
         resume_at=CASE WHEN requests>=47 AND window_start>now()-interval '1 hour'
           THEN window_start+interval '1 hour' ELSE now() END
       WHERE $2 AND resume_at<=now() AND EXISTS(SELECT FROM candidate) RETURNING singleton
     )
     UPDATE lux_benchmark_feedback_pulls f SET lease=$1,due_at=now()+interval '2 minutes'
     FROM candidate c,lux_outcome_pulls p
     WHERE f.pull_id=c.pull_id AND p.id=f.pull_id AND (NOT $2 OR EXISTS(SELECT FROM budget))
     RETURNING f.pull_id,f.lease,f.stage,f.page,f.repository_id,p.number,p.github_id,
       coalesce(p.current_repository,p.repository) AS repository`,
    [randomUUID(), anonymous],
  );
  return rows[0];
}

const retry = (pool: Pool, work: Work, error: string) =>
  pool.query(
    `UPDATE lux_benchmark_feedback_pulls SET lease=NULL,attempts=attempts+1,last_error=$3,
       due_at=now()+least(interval '24 hours',interval '5 minutes'*power(2,least(attempts,9)))
     WHERE pull_id=$1 AND lease=$2`,
    [work.pull_id, work.lease, error],
  );

// A limit applies to the whole connection, so every pull request waits for it.
// The attempt doesn't count against the one that met it.
async function wait(pool: Pool, work: Work, seconds: number, shared: boolean) {
  await pool.query(
    `UPDATE lux_benchmark_feedback_pulls SET last_error='rate_limit',
       lease=CASE WHEN lease=$1 THEN NULL ELSE lease END,
       due_at=CASE WHEN lease=$1 THEN now()+$2*interval '1 second'
         ELSE greatest(due_at,now()+$2*interval '1 second') END
     WHERE lease=$1 OR (lease IS NULL AND due_at<now()+$2*interval '1 second')`,
    [work.lease, seconds],
  );
  if (shared)
    await pool.query(
      `UPDATE lux_outcome_budget SET last_error='rate_limit',
         resume_at=greatest(resume_at,now()+$1*interval '1 second')`,
      [seconds],
    );
}

// GitHub names some limits only in the text of a 403. Any other 403 is about
// one repository, so it must not make the rest wait.
function limitSeconds(response: Response, floor: number, body = "") {
  const { headers } = response;
  const remaining = headers.get("x-ratelimit-remaining");
  const low = remaining !== null && Number(remaining) <= floor;
  if (!githubLimit(response, body) && !low) return;
  const after = headers.get("retry-after");
  const reset = low
    ? Number(headers.get("x-ratelimit-reset")) - Date.now() / 1000
    : 0;
  const delay = after
    ? Number(after) || (Date.parse(after) - Date.now()) / 1000
    : 0;
  return Math.min(86400, Math.ceil(Math.max(60, delay || 0, reset || 0)));
}

// The start of a refusal, read only to tell a limit from another 403.
async function refusal(response: Response) {
  const reader = response.body?.getReader();
  const decoder = new TextDecoder();
  let text = "";
  while (reader && response.status === 403 && text.length < 4000) {
    const chunk = await reader.read();
    if (chunk.done) break;
    text += decoder.decode(chunk.value, { stream: true });
  }
  await reader?.cancel();
  return text;
}

/** Settles a request GitHub refused. A refusal it can't place is thrown. */
async function refused(
  pool: Pool,
  work: Work,
  response: Response,
  token: boolean,
) {
  // Reading the refusal also lets go of the response.
  const seconds = limitSeconds(response, 0, await refusal(response));
  if (seconds) return wait(pool, work, seconds, !token);
  if ([404, 410, 451].includes(response.status)) return unavailable(pool, work);
  throw new Error("GitHub feedback request failed.");
}

const hidden = (page: unknown) =>
  z
    .object({ base: z.object({ repo: z.object({ private: z.boolean() }) }) })
    .parse(page).base.repo.private;

// Gone, private and blocked repositories look alike. Hide the text at once and
// keep looking, in case it was a short outage on GitHub's side.
const unavailable = (pool: Pool, work: Work) =>
  pool.query(
    `UPDATE lux_benchmark_feedback_pulls SET lease=NULL,attempts=0,last_error=NULL,stage='pull',page=1,
       unavailable_at=coalesce(unavailable_at,now()),
       due_at=now()+CASE WHEN coalesce(unavailable_at,now())>now()-interval '1 day'
         THEN interval '1 hour' ELSE interval '1 day' END
     WHERE pull_id=$1 AND lease=$2`,
    [work.pull_id, work.lease],
  );

async function savePage(
  pool: Pool,
  work: Work,
  kind: Kind,
  rows: unknown[],
  more: boolean,
) {
  const next = stages[stages.indexOf(kind) + 1];
  // A page that shifts while Lux reads can hide one item, so only a second
  // full pass without it counts as a deletion.
  const { rows: saved } = await pool.query<{ page: number; lease: string }>(
    `WITH current AS (
       SELECT pull_id,pass FROM lux_benchmark_feedback_pulls WHERE pull_id=$1 AND lease=$2 FOR UPDATE
     ), input AS (
       SELECT * FROM jsonb_to_recordset($4::jsonb) AS d(github_id bigint,created_at timestamptz,edited_at timestamptz,
         body text,author text,account_type text,app text,association text,origin text,review_state text,
         commit_sha text,review_id bigint,reply_to bigint,path text,line integer,side text)
     ), kept AS (
       INSERT INTO lux_benchmark_feedback AS i(pull_id,kind,github_id,created_at,edited_at,body,author,account_type,app,
         association,origin,review_state,commit_sha,review_id,reply_to,path,line,side,pass)
       SELECT DISTINCT ON (d.github_id) c.pull_id,$3,d.github_id,d.created_at,d.edited_at,d.body,d.author,d.account_type,d.app,
         d.association,d.origin,d.review_state,d.commit_sha,d.review_id,d.reply_to,d.path,d.line,d.side,c.pass
       FROM current c,input d
       ON CONFLICT(pull_id,kind,github_id) DO UPDATE SET
         -- GitHub gives no edit time for a review. Use the time Lux saw the change.
         edited_at=CASE WHEN $3<>'review' THEN excluded.edited_at
           WHEN i.body<>excluded.body THEN now() ELSE i.edited_at END,
         body=excluded.body,author=excluded.author,account_type=excluded.account_type,app=excluded.app,
         association=excluded.association,
         origin=CASE WHEN i.origin='human' AND excluded.origin='unknown' THEN i.origin ELSE excluded.origin END,
         review_state=excluded.review_state,commit_sha=excluded.commit_sha,review_id=excluded.review_id,
         reply_to=excluded.reply_to,path=excluded.path,line=excluded.line,side=excluded.side,
         pass=excluded.pass,missed=0,deleted_at=NULL
     ), gone AS (
       UPDATE lux_benchmark_feedback i SET missed=i.missed+1,
         deleted_at=CASE WHEN i.missed>0 THEN now() END,body=CASE WHEN i.missed>0 THEN NULL ELSE i.body END
       FROM current c WHERE NOT $5 AND i.pull_id=c.pull_id AND i.kind=$3 AND i.pass<>c.pass AND i.deleted_at IS NULL
         AND NOT EXISTS(SELECT FROM input d WHERE d.github_id=i.github_id)
     )
     UPDATE lux_benchmark_feedback_pulls f SET attempts=0,last_error=NULL,
       stage=CASE WHEN $5 THEN f.stage ELSE $6 END,page=CASE WHEN $5 THEN f.page+1 ELSE 1 END
     FROM current c WHERE f.pull_id=c.pull_id RETURNING f.page`,
    [
      work.pull_id,
      work.lease,
      kind,
      JSON.stringify(rows),
      more,
      next ?? "pull",
    ],
  );
  if (!saved.length) return;
  work.page = saved[0]!.page;
  if (!more) work.stage = next ?? "pull";
  return work.stage;
}

const complete = (pool: Pool, work: Work) =>
  pool.query(
    `UPDATE lux_benchmark_feedback_pulls f SET lease=NULL,completed_at=now(),saved_updated_at=reading_updated_at,
       due_at=now()+CASE WHEN EXISTS(SELECT FROM lux_benchmark_feedback i
           WHERE i.pull_id=f.pull_id AND i.missed>0 AND i.deleted_at IS NULL) THEN interval '5 minutes'
         WHEN closed THEN interval '7 days' ELSE interval '12 hours' END
     WHERE pull_id=$1 AND lease=$2`,
    [work.pull_id, work.lease],
  );

const paths = (work: Work, kind: Kind) =>
  kind === "comment"
    ? `issues/${work.number}/comments`
    : `pulls/${work.number}/${kind === "review" ? "reviews" : "comments"}`;

/** Returns whether the same pull request has more to read now. */
async function step(
  pool: Pool,
  work: Work,
  get: (path: string) => Promise<Response>,
  token: boolean,
  verified: boolean,
) {
  const root = work.repository_id
    ? `repositories/${work.repository_id}`
    : `repos/${work.repository}`;
  // A connection may also read private repositories, so a claim that
  // continues a pass checks again that this one is still public.
  const checking = work.stage === "pull" || (token && !verified);
  const response = await get(
    checking || work.stage === "pull"
      ? `${root}/pulls/${work.number}`
      : `${root}/${paths(work, work.stage)}?per_page=100&page=${work.page}`,
  );
  if (!response.ok) {
    const moved =
      checking &&
      !work.repository_id &&
      response.status === 301 &&
      movedTo(response, work.number);
    if (!moved) {
      await refused(pool, work, response, token);
      return false;
    }
    await response.body?.cancel();
    // Only the number is used. The next request builds its own address.
    work.repository_id = moved;
    const kept = await pool.query(
      "UPDATE lux_benchmark_feedback_pulls SET repository_id=$3 WHERE pull_id=$1 AND lease=$2",
      [work.pull_id, work.lease, moved],
    );
    return kept.rowCount === 1;
  }
  const page = await readPage(response, 32_000_000);
  if (checking) {
    if (hidden(page)) {
      await unavailable(pool, work);
      return false;
    }
    const pull = publicPull.parse(page);
    const repository = pull.base.repo;
    if (
      !repository.id ||
      pull.number !== work.number ||
      (work.github_id && work.github_id !== String(pull.id)) ||
      (work.repository_id && work.repository_id !== String(repository.id)) ||
      (!work.repository_id &&
        repository.full_name.toLowerCase() !== work.repository)
    )
      throw new Error("Mismatched pull request.");
    if (work.stage === "pull") {
      const kept = await pool.query(
        `UPDATE lux_benchmark_feedback_pulls SET pass=pass+1,stage='comment',page=1,repository_id=$3,
           closed=$4,reading_updated_at=$5,unavailable_at=NULL,attempts=0,last_error=NULL
         WHERE pull_id=$1 AND lease=$2`,
        [
          work.pull_id,
          work.lease,
          repository.id,
          pull.state === "closed",
          pull.updated_at,
        ],
      );
      if (!kept.rowCount) return false;
      work.stage = "comment";
      work.page = 1;
      work.repository_id = String(repository.id);
    }
  } else if (work.stage !== "pull") {
    const more = /rel="next"/.test(response.headers.get("link") || "");
    const rows = feedbackRows(work.stage, page);
    // The repository can turn private while a connection reads the pages, and
    // the connection would still see it. Look once more before the pass
    // counts. The last page is saved after that, so a failure here retries
    // from this page and not from the start.
    if (token && !more && work.stage === stages.at(-1)) {
      const again = await get(`${root}/pulls/${work.number}`);
      if (!again.ok) {
        await refused(pool, work, again, token);
        return false;
      }
      if (hidden(await readPage(again, 32_000_000))) {
        await unavailable(pool, work);
        return false;
      }
    }
    const stage = await savePage(pool, work, work.stage, rows, more);
    if (!stage) return false;
    if (stage === "pull") {
      await complete(pool, work);
      return false;
    }
  }
  // Leave the operator part of their hourly quota.
  const seconds = token && limitSeconds(response, 500);
  if (!seconds) return true;
  await wait(pool, work, seconds, false);
  return false;
}

function movedTo(response: Response, number: number) {
  const target = new URL(
    response.headers.get("location") || "",
    "https://api.github.com",
  );
  const match = /^\/repositories\/([1-9]\d{0,15})\/pulls\/(\d+)$/.exec(
    target.pathname,
  );
  return (
    target.origin === "https://api.github.com" &&
    Number(match?.[2]) === number &&
    match![1]!
  );
}

export async function connectionToken(
  pool: Pool,
  connection: string,
  until: number,
) {
  const [owner, installation, extra] = connection.split("/");
  if (
    !owner ||
    !/^[1-9]\d{0,14}$/.test(installation ?? "") ||
    extra !== undefined
  )
    throw new Error("Select one operator connection.");
  const store = new PostgresStore(owner, pool);
  if (!(await isOperator(store))) throw new Error("Inactive operator.");
  return userAccessToken(
    store,
    Number(installation),
    AbortSignal.timeout(Math.max(1, until - Date.now())),
  );
}

/** Reads what is due until the deadline. Anonymous reads make one request. */
export async function refreshFeedback(
  pool: Pool,
  deadline: number,
  request = fetch,
) {
  // A request needs some time left to finish.
  const open = () => Date.now() < deadline - 250;
  if (!open()) return;
  await prepare(pool);
  const connection = process.env.LUX_OUTCOME_GITHUB_CONNECTION;
  let token: string | undefined;
  while (open()) {
    const work = await claim(pool, !connection);
    if (!work) return;
    try {
      token ??= connection
        ? await connectionToken(pool, connection, deadline)
        : undefined;
    } catch {
      await retry(pool, work, "connection");
      return;
    }
    const get = (path: string) =>
      request(`https://api.github.com/${path}`, {
        signal: AbortSignal.timeout(
          Math.max(1, Math.min(5000, deadline - Date.now())),
        ),
        redirect: "manual",
        cache: "no-store",
        headers: {
          Accept: "application/vnd.github+json",
          "X-GitHub-Api-Version": "2022-11-28",
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
        },
      });
    try {
      let verified = false,
        more = true;
      do {
        more = await step(pool, work, get, !!token, verified);
        // A redirect leaves the check to the next request.
        verified ||= more && work.stage !== "pull" && !!work.repository_id;
      } while (more && token && open());
      if (more)
        await pool.query(
          "UPDATE lux_benchmark_feedback_pulls SET lease=NULL,due_at=now() WHERE pull_id=$1 AND lease=$2",
          [work.pull_id, work.lease],
        );
    } catch {
      // The error can quote what GitHub sent, so keep only its kind.
      await retry(pool, work, "request");
    }
    if (!token) return;
  }
}

/** Starts a new full pass for every linked pull request, whatever was saved. */
export async function queueFeedback(pool: Pool) {
  const { rowCount } = await pool.query(
    `INSERT INTO lux_benchmark_feedback_pulls(pull_id)
     SELECT pull_id FROM lux_benchmark_results WHERE pull_id IS NOT NULL
     ON CONFLICT(pull_id) DO UPDATE SET due_at=now(),lease=NULL,attempts=0,last_error=NULL,
       stage='pull',page=1,completed_at=NULL`,
  );
  return rowCount ?? 0;
}

const origins = ["human", "automated", "unknown"] as const;
export const feedbackQuery = z
  .object({
    origin: z.enum(origins).optional(),
    limit: z.coerce.number().int().min(1).max(100).default(50),
    cursor: z
      .string()
      .regex(/^(comment|review|inline)-[1-9]\d{0,17}$/)
      .optional(),
  })
  .strict();

// GitHub wraps inline comments in a review that says nothing itself. It is saved,
// so totals match GitHub, but there is nothing to read.
const readable =
  "NOT (i.kind='review' AND i.review_state='commented' AND i.body IS NOT DISTINCT FROM '')";

const anchors = {
  comment: "issuecomment-",
  review: "pullrequestreview-",
  inline: "discussion_r",
};

/** One page of a benchmark's feedback, with the replies after their thread's
 * first comment. The caller checks admin access. */
export async function readFeedback(
  store: Pick<PostgresStore, "query">,
  resultId: string,
  query: z.infer<typeof feedbackQuery>,
) {
  const pull = (
    await store.query(
      `SELECT b.pull_id,b.run_id,coalesce(b.finding_id,p.external_finding) AS finding_id,p.number,
         coalesce(p.current_repository,p.repository) AS repository,f.completed_at,f.unavailable_at
       FROM lux_benchmark_results b JOIN lux_outcome_pulls p ON p.id=b.pull_id
       LEFT JOIN lux_benchmark_feedback_pulls f ON f.pull_id=b.pull_id WHERE b.id=$1`,
      [resultId],
    )
  ).rows[0];
  ensure(pull, "Pull request not found.", 404);
  const about = {
    runId: pull.run_id as string | null,
    findingId: pull.finding_id as string | null,
    checkedAt: (pull.completed_at?.toISOString() ?? null) as string | null,
    unavailable: !!pull.unavailable_at,
  };
  const counts = { human: 0, automated: 0, unknown: 0 };
  if (about.unavailable)
    return { ...about, counts, items: [], nextCursor: null };
  const totals = await store.query(
    `SELECT origin,count(*)::int AS count FROM lux_benchmark_feedback i WHERE pull_id=$1 AND ${readable} GROUP BY origin`,
    [pull.pull_id],
  );
  for (const row of totals.rows)
    counts[row.origin as keyof typeof counts] = row.count;
  const [kind, number] = query.cursor?.split("-") ?? [];
  const { rows } = await store.query(
    `WITH ordered AS (
       SELECT i.*,(coalesce(t.created_at,i.created_at),coalesce(t.github_id,i.github_id),i.created_at,i.kind,i.github_id) AS place
       FROM lux_benchmark_feedback i LEFT JOIN lux_benchmark_feedback t
         ON t.pull_id=i.pull_id AND t.kind='inline' AND i.kind='inline' AND t.github_id=i.reply_to
       WHERE i.pull_id=$1 AND ${readable}
     )
     SELECT * FROM ordered WHERE ($2::text IS NULL OR origin=$2)
       AND ($3::text IS NULL OR place>(SELECT place FROM ordered WHERE kind=$3 AND github_id=$4::bigint))
     ORDER BY place LIMIT $5`,
    [
      pull.pull_id,
      query.origin ?? null,
      kind ?? null,
      number ?? null,
      query.limit + 1,
    ],
  );
  const shown = rows.slice(0, query.limit);
  const last = shown.at(-1);
  return {
    ...about,
    counts,
    items: shown.map((row) => ({
      kind: row.kind as Kind,
      // IDs from GitHub stay strings, so a browser can't round them.
      id: String(row.github_id),
      // Built here, so text from GitHub never becomes a link.
      url: `https://github.com/${pull.repository}/pull/${pull.number}#${anchors[row.kind as Kind]}${row.github_id}`,
      createdAt: row.created_at.toISOString() as string,
      editedAt: (row.edited_at?.toISOString() ?? null) as string | null,
      deletedAt: (row.deleted_at?.toISOString() ?? null) as string | null,
      text: row.body as string | null,
      author: row.author as string | null,
      accountType: row.account_type as string | null,
      app: row.app as string | null,
      association: row.association as string | null,
      origin: row.origin as (typeof origins)[number],
      reviewState: row.review_state as string | null,
      commit: row.commit_sha as string | null,
      reviewId: row.review_id && String(row.review_id),
      replyTo: row.reply_to && String(row.reply_to),
      path: row.path as string | null,
      line: row.line as number | null,
      side: row.side as "LEFT" | "RIGHT" | null,
    })),
    nextCursor:
      rows.length > shown.length && last
        ? `${last.kind}-${last.github_id}`
        : null,
  };
}
export type BenchmarkFeedback = Awaited<ReturnType<typeof readFeedback>>;
