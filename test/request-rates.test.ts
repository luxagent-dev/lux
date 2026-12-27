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

// The same workspace serves the dashboard and the versioned API.
test("searches share a separate allowance for each person in each workspace", async () => {
  const pool = fakePool();
  const now = new Date("2026-11-29T04:00:30Z");
  const hit = (method: string, path: string, actor = "one", owner = "team") =>
    enforceRequestRate(pool, owner, method, now, { path, actor });
  const searches = [
    ["POST", "/api/findings/search"],
    ["POST", "/api/v1/history/search"],
    ["POST", "/api/history/search/"],
    ["POST", "/api/v1/findings/search"],
  ] as const;
  const limit = Math.min(300, REQUEST_RATE_LIMITS.write);
  for (let i = 0; i < limit; i++) {
    const [method, path] = searches[i % searches.length]!;
    await hit(method, path);
  }
  for (const [method, path] of searches)
    await assert.rejects(hit(method, path), RateLimitError);
  await hit("GET", "/api/findings/team");
  await hit("GET", "/api/v1/findings/team");
  await hit("POST", "/api/projects");
  await hit("POST", "/api/history/search", "two");
  await hit("POST", "/api/history/search", "one", "other");
});

test("a full write allowance still permits a search", async () => {
  const pool = fakePool();
  const now = new Date("2026-11-29T04:00:30Z");
  const hit = (method: string, path: string) =>
    enforceRequestRate(pool, "team", method, now, { path, actor: "one" });
  for (let i = 0; i < REQUEST_RATE_LIMITS.write; i++)
    await hit("PUT", "/api/projects/one");
  await assert.rejects(hit("POST", "/api/v1/projects"), RateLimitError);
  await assert.rejects(
    hit("POST", "/api/findings/team/invites"),
    RateLimitError,
  );
  await hit("POST", "/api/history/search");
  await hit("POST", "/api/v1/findings/search");
  await hit("GET", "/api/findings/team");
});

test("only searches within a member's allowance count toward the workspace limit", async () => {
  const pool = fakePool();
  const now = new Date("2026-11-29T04:00:30Z");
  const search = (actor: string, owner = "team") =>
    enforceRequestRate(pool, owner, "POST", now, {
      actor,
      path: "/api/history/search",
    });
  const limit = Math.min(300, REQUEST_RATE_LIMITS.write);
  for (let i = 0; i < 1200; i++) {
    const actor = String(Math.floor(i / limit));
    await search(actor);
    if (i === limit - 1) {
      await assert.rejects(search(actor), RateLimitError);
      await enforceRequestRate(pool, "team", "PUT", now, {
        actor,
        path: "/api/projects/one",
      });
    }
  }
  await assert.rejects(search("another"), RateLimitError);
  await search("another", "other");
  await enforceRequestRate(pool, "team", "POST", now, {
    actor: "another",
    path: "/api/projects",
  });
  await enforceRequestRate(pool, "team", "GET", now, {
    actor: "another",
    path: "/api/findings/team",
  });
});

test("the team list still counts as a read", async () => {
  const pool = fakePool();
  const now = new Date("2026-11-29T04:00:30Z");
  for (let i = 0; i < REQUEST_RATE_LIMITS.read; i++)
    await enforceRequestRate(pool, "team", "GET", now);
  await assert.rejects(
    enforceRequestRate(pool, "team", "GET", now, {
      actor: "one",
      path: "/api/findings/team",
    }),
    RateLimitError,
  );
  await enforceRequestRate(pool, "team", "POST", now, {
    actor: "one",
    path: "/api/findings/search",
  });
});
