import test from "node:test";
import assert from "node:assert/strict";
import type { Pool } from "pg";
import { customerGuide } from "../src/customer-guide.ts";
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
function apiPaths(path: string) {
  return [`/api${path}`, `/api${path}/`, `/api/v1${path}`, `/api/v1${path}/`];
}

test("published operations count toward the read, search or change allowance", async () => {
  const now = new Date("2026-11-29T04:00:30Z");
  const counts = async (method: string, path: string) => {
    const pool = fakePool();
    await enforceRequestRate(pool, "team", method, now, { path, actor: "one" });
    return pool.counts;
  };
  const read = await counts("GET", "/api/projects");
  const search = await counts("POST", "/api/history/search");
  const change = await counts("POST", "/api/projects");
  const uuid = "abc123de-4567-4890-abcd-123456789abc";
  const ids = [uuid, "made-up-id", uuid.toUpperCase()];
  for (const [method, route, scope] of customerGuide.operations) {
    // Invitation previews always count against the signed-in person's allowance.
    const personal =
      method === "POST" && route === "/workspace/invitations/preview";
    // Searching for an issue changes nothing, but takes permission to link one.
    const searches =
      scope === "read" || route === "/findings/{id}/linear/search";
    const expected =
      method === "GET" ? read : searches && !personal ? search : change;
    const samples = route!.includes("{")
      ? ids.map((id) => route!.replace(/\{\w+\}/g, id))
      : [route!];
    for (const path of samples.flatMap(apiPaths))
      assert.deepEqual(
        await counts(method!, path),
        expected,
        `${method} ${path}`,
      );
  }
});

const searches = [
  "/findings/search",
  "/findings/views/search",
  "/history/search",
  "/reviews/search",
].flatMap(apiPaths);

test("searches share a separate allowance for each person in each workspace", async () => {
  const pool = fakePool();
  const now = new Date("2026-11-29T04:00:30Z");
  const hit = (method: string, path: string, actor = "one", owner = "team") =>
    enforceRequestRate(pool, owner, method, now, { path, actor });
  const limit = Math.min(300, REQUEST_RATE_LIMITS.write);
  for (let i = 0; i < limit; i++)
    await hit("POST", searches[i % searches.length]!);
  for (const path of searches)
    await assert.rejects(hit("POST", path), RateLimitError, path);
  await hit("GET", "/api/findings/team");
  await hit("GET", "/api/v1/findings/team");
  await hit("POST", "/api/projects");
  await hit("POST", "/api/history/search", "two");
  await hit("POST", "/api/history/search", "one", "other");
});

test("searches and project changes use separate allowances", async () => {
  const pool = fakePool();
  const now = new Date("2026-11-29T04:00:30Z");
  const hit = (method: string, path: string, actor = "one") =>
    enforceRequestRate(pool, "team", method, now, { path, actor });
  for (let i = 1; i < REQUEST_RATE_LIMITS.write; i++)
    await hit("PUT", "/api/projects/one");
  for (const [index, path] of searches.entries())
    await hit("POST", path, `member-${index}`);
  await hit("POST", "/api/projects");
  await assert.rejects(hit("POST", "/api/v1/projects"), RateLimitError);
  await assert.rejects(
    hit("POST", "/api/findings/team/invites"),
    RateLimitError,
  );
  await hit("POST", "/api/history/search");
  await hit("POST", "/api/v1/findings/search", "two");
  await hit("GET", "/api/findings/team");
});

test("only searches within a member's allowance count toward the workspace limit", async () => {
  const pool = fakePool();
  const now = new Date("2026-11-29T04:00:30Z");
  const search = (actor: string, owner = "team", index = 0) =>
    enforceRequestRate(pool, owner, "POST", now, {
      actor,
      path: searches[index % searches.length]!,
    });
  const limit = Math.min(300, REQUEST_RATE_LIMITS.write);
  for (let i = 0; i < 1200; i++) {
    const actor = String(Math.floor(i / limit));
    await search(actor, "team", i);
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
  const change = enforceRequestRate(pool, "team", "POST", now, {
    actor: "another",
    path: "/api/projects",
  });
  if (REQUEST_RATE_LIMITS.write === 1)
    await assert.rejects(change, RateLimitError);
  else await change;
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
