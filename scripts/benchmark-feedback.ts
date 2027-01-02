import { pathToFileURL } from "node:url";
import { Pool } from "pg";
import { feedbackRows, queueFeedback } from "../src/benchmark-feedback.ts";
import { pullReference } from "../src/benchmark-inputs.ts";
import { githubLimit } from "../src/github-limit.ts";

// Queues and checks the feedback backfill. It prints counts, pull request
// addresses, IDs and times, and never an author or any text.

type Counts = { comment: number; review: number; inline: number };

class Refused extends Error {}

async function githubCounts(
  path: string,
  request: typeof fetch,
  token?: string,
): Promise<Counts | "refused" | null> {
  const get = async (suffix: string) => {
    const response = await request(`https://api.github.com/${path}${suffix}`, {
      signal: AbortSignal.timeout(10000),
      headers: {
        Accept: "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
    });
    if ([404, 410, 451].includes(response.status)) return null;
    // A 403 that isn't a limit is about this repository. The others can
    // still be compared.
    if (
      response.status === 403 &&
      !githubLimit(response, await response.text())
    )
      return "refused";
    if (!response.ok)
      throw new Refused(
        `GitHub answered ${response.status}. ${token ? "Try again later." : "Set GITHUB_TOKEN for a higher limit."}`,
      );
    return response;
  };
  const pull = await get("");
  if (!pull || pull === "refused") return pull;
  const { comments, review_comments: inline, base } = await pull.json();
  if (base?.repo?.private !== false) return null;
  // GitHub gives no total for reviews, and a token's owner also gets their own
  // unsent review. Count each page the way the import does.
  let review = 0;
  for (let page = 1; ; page++) {
    const reviews = await get(`/reviews?per_page=100&page=${page}`);
    if (!reviews || reviews === "refused") return reviews;
    review += feedbackRows("review", await reviews.json()).length;
    if (!/rel="next"/.test(reviews.headers.get("link") ?? "")) break;
  }
  return { comment: comments, review, inline };
}

const sum = (rows: Counts[]) =>
  rows.reduce(
    (total, row) => ({
      comment: total.comment + row.comment,
      review: total.review + row.review,
      inline: total.inline + row.inline,
    }),
    { comment: 0, review: 0, inline: 0 },
  );

/** Compares what is saved with GitHub's own totals, read now. */
export async function feedbackReport(
  pool: Pool,
  request = fetch,
  token = process.env.GITHUB_TOKEN,
) {
  const { rows } = await pool.query(
    `SELECT coalesce(p.current_repository,p.repository)||'#'||p.number AS pull,
       coalesce('repositories/'||f.repository_id,'repos/'||coalesce(p.current_repository,p.repository))||'/pulls/'||p.number AS path,
       CASE WHEN f.pull_id IS NULL THEN 'not_queued' WHEN f.unavailable_at IS NOT NULL THEN 'unavailable'
         WHEN f.completed_at IS NOT NULL THEN 'complete' WHEN f.attempts>0 THEN 'retrying' ELSE 'waiting' END AS status,
       f.last_error,
       count(i.*) FILTER(WHERE i.kind='comment')::int AS comment,
       count(i.*) FILTER(WHERE i.kind='review')::int AS review,
       count(i.*) FILTER(WHERE i.kind='inline')::int AS inline
     FROM lux_benchmark_results b JOIN lux_outcome_pulls p ON p.id=b.pull_id
     LEFT JOIN lux_benchmark_feedback_pulls f ON f.pull_id=p.id
     LEFT JOIN lux_benchmark_feedback i ON i.pull_id=p.id AND i.deleted_at IS NULL
     GROUP BY p.id,f.pull_id ORDER BY p.id`,
  );
  const compared = [];
  for (let at = 0; at < rows.length; at += 8)
    compared.push(
      ...(await Promise.all(
        rows.slice(at, at + 8).map(async (row) => {
          const github = await githubCounts(row.path, request, token);
          return {
            pull: row.pull as string,
            status: row.status as string,
            error: row.last_error as string | null,
            saved: {
              comment: row.comment,
              review: row.review,
              inline: row.inline,
            },
            github: github === "refused" ? null : github,
            // GitHub wouldn't say, so nothing is known about this one.
            refused: github === "refused",
          };
        }),
      )),
    );
  const status: Record<string, number> = {};
  for (const row of compared)
    status[row.status] = (status[row.status] ?? 0) + 1;
  const readable = compared.filter((row) => row.github);
  return {
    linked: compared.length,
    status,
    saved: sum(readable.map((row) => row.saved)),
    github: sum(readable.map((row) => row.github!)),
    // A pull request GitHub no longer shows is settled once Lux has hidden it.
    differences: compared.filter((row) =>
      row.refused
        ? true
        : row.github
          ? row.status !== "complete" ||
            JSON.stringify(row.saved) !== JSON.stringify(row.github)
          : row.status !== "unavailable",
    ),
  };
}

/** What is saved for one pull request, without authors or text. */
export async function feedbackIds(pool: Pool, reference: string) {
  const pull = pullReference(reference);
  if (!pull) throw new Refused("Name a pull request, like org/project#12.");
  const { rows } = await pool.query(
    `SELECT i.kind,i.github_id::text AS id,i.origin,i.created_at AS "createdAt",i.edited_at AS "editedAt",
       i.deleted_at AS "deletedAt",i.review_id::text AS "reviewId",i.reply_to::text AS "replyTo",length(i.body) AS characters
     FROM lux_benchmark_feedback i JOIN lux_outcome_pulls p ON p.id=i.pull_id
     WHERE coalesce(p.current_repository,p.repository)=$1 AND p.number=$2
     ORDER BY i.created_at,i.kind,i.github_id`,
    [pull.repository, pull.number],
  );
  return rows;
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  const [mode = "--dry-run", reference, ...extra] = process.argv.slice(2);
  const connectionString = process.env.LUX_OUTCOME_DATABASE_URL;
  const pool = new Pool({ connectionString, max: 1 });
  try {
    if (!connectionString) throw new Refused("Set LUX_OUTCOME_DATABASE_URL.");
    if (extra.length || (mode === "--list") !== !!reference)
      throw new Refused("Use --dry-run, --queue, --report or --list PULL.");
    if (mode === "--dry-run") {
      const { rows } = await pool.query(
        "SELECT count(*)::int AS linked FROM lux_benchmark_results WHERE pull_id IS NOT NULL",
      );
      console.log(JSON.stringify({ mode, ...rows[0] }));
    } else if (mode === "--queue")
      console.log(JSON.stringify({ mode, queued: await queueFeedback(pool) }));
    else if (mode === "--report") {
      const report = await feedbackReport(pool);
      console.log(JSON.stringify(report, null, 2));
      if (report.differences.length) process.exitCode = 1;
    } else if (mode === "--list")
      console.log(JSON.stringify(await feedbackIds(pool, reference!), null, 2));
    else throw new Refused("Use --dry-run, --queue, --report or --list PULL.");
  } catch (error) {
    // Another error could quote saved text.
    console.error(
      error instanceof Refused
        ? error.message
        : "Feedback command failed. Check the database settings and migrations.",
    );
    process.exitCode = 1;
  } finally {
    await pool.end();
  }
}
