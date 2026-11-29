import test from "node:test";
import assert from "node:assert/strict";
import type { Pool } from "pg";
import {
  enforceRequestRate,
  RateLimitError,
  REQUEST_RATE_LIMITS,
} from "../src/request-rates.ts";

function fakePool() {
  const counts = new Map<string, number>();
  return {
    counts,
    query: async (sql: string, values: unknown[]) => {
      if (sql.startsWith("DELETE")) return { rows: [] };
      const key = values.slice(0, 3).map(String).join("|");
      const count = (counts.get(key) || 0) + 1;
      counts.set(key, count);
      return { rows: [{ count }] };
    },
  } as unknown as Pool & { counts: Map<string, number> };
}

test("request limits reject an account past its per-minute budget", async () => {
  const pool = fakePool();
  const now = new Date("2026-11-29T04:00:30Z");
  for (let i = 0; i < REQUEST_RATE_LIMITS.write; i++)
    await enforceRequestRate(pool, "acct", "POST", now);
  await assert.rejects(
    enforceRequestRate(pool, "acct", "POST", now),
    (error: unknown) =>
      error instanceof RateLimitError &&
      error.status === 429 &&
      error.retryAfter === 30,
  );
  // Reads, other accounts, and the next window keep their own budgets.
  await enforceRequestRate(pool, "acct", "GET", now);
  await enforceRequestRate(pool, "other", "POST", now);
  await enforceRequestRate(
    pool,
    "acct",
    "POST",
    new Date("2026-11-29T04:01:00Z"),
  );
});

test("request limits fail open when their storage is unavailable", async () => {
  const pool = {
    query: async () => {
      throw new Error("database unavailable");
    },
  } as unknown as Pool;
  await enforceRequestRate(pool, "acct", "POST");
  await enforceRequestRate(
    () => {
      throw new Error("DATABASE_URL is required.");
    },
    "acct",
    "GET",
  );
});
