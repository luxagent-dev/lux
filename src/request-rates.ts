import type { Pool } from "pg";
import { UserError } from "./domain.ts";

// Per-account API request limits for hosted mode. Each window is one minute.
// Reads and writes have separate budgets so polling cannot block changes.
export const REQUEST_RATE_LIMITS = {
  read: Number(process.env.LUX_READ_REQUESTS_PER_MINUTE) || 1200,
  write: Number(process.env.LUX_WRITE_REQUESTS_PER_MINUTE) || 300,
} as const;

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
) {
  if (process.env.LUX_REQUEST_RATE_LIMITS === "off") return;
  const bucket = method === "GET" || method === "HEAD" ? "read" : "write";
  const window = new Date(Math.floor(now.getTime() / 60000) * 60000);
  let count: number;
  try {
    const pool = typeof connection === "function" ? connection() : connection;
    const result = await pool.query(
      `INSERT INTO lux_request_rates(owner,bucket,window_start,count) VALUES($1,$2,$3,1)
       ON CONFLICT (owner,bucket,window_start) DO UPDATE SET count=lux_request_rates.count+1
       RETURNING count`,
      [owner, bucket, window],
    );
    count = Number(result.rows[0]?.count) || 0;
    // The first request in a window removes this account's expired windows.
    if (count === 1)
      await pool.query(
        "DELETE FROM lux_request_rates WHERE owner=$1 AND window_start < $2",
        [owner, new Date(window.getTime() - 3600000)],
      );
  } catch {
    // Rate limiting must not take the API down when its storage is unavailable.
    return;
  }
  if (count > REQUEST_RATE_LIMITS[bucket])
    throw new RateLimitError(
      Math.max(1, Math.ceil((window.getTime() + 60000 - now.getTime()) / 1000)),
    );
}
