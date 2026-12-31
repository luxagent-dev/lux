import type { Pool } from "pg";
import { UserError } from "./domain.ts";
import { asBookkeeping } from "./dispatch-pacing.ts";

// Per-account API request limits for hosted mode. Each window is one minute.
// Reads and writes have separate budgets so polling cannot block changes.
export const REQUEST_RATE_LIMITS = {
  read: Number(process.env.LUX_READ_REQUESTS_PER_MINUTE) || 1200,
  write: Number(process.env.LUX_WRITE_REQUESTS_PER_MINUTE) || 300,
} as const;

const searchPaths = new Set([
  "/api/findings/export",
  "/api/findings/search",
  "/api/findings/team",
  "/api/findings/views/search",
  "/api/findings/workflow",
  "/api/history/search",
  "/api/quickstart/plan",
  "/api/reviews/repositories",
  "/api/reviews/search",
]);

function usesSearchAllowance(path: string) {
  return (
    searchPaths.has(path) ||
    /^\/api\/projects\/[^/]+\/issue-preview$/.test(path) ||
    /^\/api\/findings\/[^/]+\/(?:github-issue|linear\/search)$/.test(path)
  );
}

export class RateLimitError extends UserError {
  readonly code = "rate_limited";
  retryAfter: number;
  constructor(retryAfter: number) {
    super("Too many requests. Wait a minute and try again.", 429);
    this.retryAfter = retryAfter;
  }
}

export async function enforceRequestRate(
  connection: Pool | (() => Pool),
  owner: string,
  method: string,
  now = new Date(),
  context?: { path: string; actor: string },
) {
  if (process.env.LUX_REQUEST_RATE_LIMITS === "off") return;
  const path = context?.path
    .replace(/^\/api\/v1(?=\/)/, "/api")
    .replace(/\/$/, "");
  if (context && method === "POST" && path && usesSearchAllowance(path)) {
    // Stop here when this person is over their limit. A refused request
    // must not use up the searches left for everyone else.
    await enforceRate(
      connection,
      {
        key: `search:${JSON.stringify([owner, context.actor])}`,
        bucket: "write",
        limit: Math.min(300, REQUEST_RATE_LIMITS.write),
        storage: "allow",
      },
      now,
    );
    return enforceRate(
      connection,
      {
        key: `search-workspace:${owner}`,
        bucket: "write",
        limit: 1200,
        storage: "allow",
      },
      now,
    );
  }
  const bucket = method === "GET" || method === "HEAD" ? "read" : "write";
  // Rate limiting must not take the API down when its storage is unavailable.
  await enforceRate(
    connection,
    {
      key: owner,
      bucket,
      limit: REQUEST_RATE_LIMITS[bucket],
      storage: "allow",
    },
    now,
  );
}

export interface RateRule {
  // Whose budget this is, for example an account owner.
  key: string;
  // Separate budgets for the same key, for example reads and writes.
  bucket: string;
  // Requests allowed in each window.
  limit: number;
  // How long a window is. One minute unless it is a day.
  windowMs?: typeof DAY_MS;
  // What to do when the counter cannot be read: allow the request, or refuse
  // it when the limit is the only protection, as for password guessing.
  storage: "allow" | "refuse";
}

const MINUTE_MS = 60000;
export const DAY_MS = 86400000;
const windowStart = (now: Date, windowMs: number = MINUTE_MS) =>
  new Date(Math.floor(now.getTime() / windowMs) * windowMs);

// Counts one request against the current window and throws RateLimitError
// once the window's limit is passed.
export async function enforceRate(
  connection: Pool | (() => Pool),
  rule: RateRule,
  now = new Date(),
) {
  const window = windowStart(now, rule.windowMs);
  let count: number;
  try {
    const pool = typeof connection === "function" ? connection() : connection;
    // Counting a request is not work for the dispatcher, so a read stays a read.
    count = await asBookkeeping(async () => {
      const result = await pool.query(
        `INSERT INTO lux_request_rates(owner,bucket,window_start,count) VALUES($1,$2,$3,1)
         ON CONFLICT (owner,bucket,window_start) DO UPDATE SET count=lux_request_rates.count+1
         RETURNING count`,
        [rule.key, rule.bucket, window],
      );
      const count = Number(result.rows[0]?.count) || 0;
      // The first request in a window removes this budget's expired windows.
      if (count === 1)
        await pool.query(
          "DELETE FROM lux_request_rates WHERE owner=$1 AND bucket=$2 AND window_start < $3",
          [
            rule.key,
            rule.bucket,
            new Date(window.getTime() - Math.max(3600000, rule.windowMs ?? 0)),
          ],
        );
      return count;
    });
  } catch (error) {
    if (rule.storage === "allow") return;
    throw error;
  }
  if (count > rule.limit)
    throw new RateLimitError(
      Math.max(
        1,
        Math.ceil(
          (window.getTime() + (rule.windowMs ?? MINUTE_MS) - now.getTime()) /
            1000,
        ),
      ),
    );
}

// Every count is kept for two days.
const KEEP_COUNTS_MS = 2 * DAY_MS;

// Removes counts that nothing uses again. A budget that is used again removes
// its own old counts above. Each step is small, and one call takes 20 at most.
export async function removeOldRequestCounts(
  pool: Pool,
  now = new Date(),
  limit = 5000,
) {
  for (let step = 0; step < 20; step++) {
    const { rowCount } = await asBookkeeping(() =>
      pool.query(
        `DELETE FROM lux_request_rates WHERE ctid=ANY(ARRAY(
           SELECT ctid FROM lux_request_rates WHERE window_start<$1 LIMIT $2))`,
        [new Date(now.getTime() - KEEP_COUNTS_MS), limit],
      ),
    );
    if ((rowCount ?? 0) < limit) return;
  }
}

// Takes back one request that enforceRate counted, when what it paid for did
// not happen. `now` must be the time given to enforceRate.
export async function returnRate(
  connection: Pool | (() => Pool),
  rule: Pick<RateRule, "key" | "bucket" | "windowMs">,
  now: Date,
) {
  const pool = typeof connection === "function" ? connection() : connection;
  await asBookkeeping(() =>
    pool.query(
      "UPDATE lux_request_rates SET count=count-1 WHERE owner=$1 AND bucket=$2 AND window_start=$3 AND count>0",
      [rule.key, rule.bucket, windowStart(now, rule.windowMs)],
    ),
  );
}
