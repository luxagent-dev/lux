import { readBenchmarks } from "../src/benchmarks.ts";
import { benchmarkTotals } from "../src/benchmark-inputs.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import { PostgresStore } from "../src/postgres.ts";
import { performanceDatabase } from "./performance-database.ts";
import { receiveGithubWebhook } from "../src/github-deployments.ts";
import { refreshOutcomes, outcomeDueSql } from "../src/outcome-refresh.ts";

const at = "2026-10-10T18:00:00Z";
const repo = { full_name: "org/project", private: false };
const head = "a".repeat(40);
const pull = {
  number: 42,
  id: 345,
  base: { repo },
  head: { sha: head },
  state: "open",
  created_at: at,
  updated_at: at,
  closed_at: null,
  merged_at: null,
  merge_commit_sha: null,
  body: "secret",
};
const events = [
  { id: 1, event: "closed", created_at: at },
  { id: 2, event: "reopened", created_at: at },
  {
    id: 3,
    event: "reviewed",
    state: "CHANGES_REQUESTED",
    submitted_at: at,
    commit_id: head,
    body: "secret",
    user: { login: "private-user" },
  },
  { event: "committed", sha: head, message: "secret" },
  { event: "commented", body: "secret" },
];

test("refresh deduplicates pages, follows the public timeline and ignores stale deliveries", async (t) => {
  const db = await performanceDatabase();
  t.after(db.close);
  const pool = db.pool,
    store = new PostgresStore("__github__", pool);
  const tick = (request: typeof fetch) =>
    refreshOutcomes(pool, Date.now() + 5000, request);
  const current = async () =>
    (await pool.query("SELECT * FROM lux_outcome_pulls")).rows[0];
  const due = () => pool.query("UPDATE lux_outcome_pulls SET due_at=now()");
  const history = async () =>
    (await pool.query("SELECT * FROM lux_outcome_decisions ORDER BY kind"))
      .rows;
  assert.equal((await pool.query(outcomeDueSql())).rowCount, 0);
  await pool.query(
    "INSERT INTO lux_outcome_pulls(owner,repository,number,context,discovery,fix) VALUES('__public_catalog__','org/project',42,'organic','unknown','unknown')",
  );
  const requests: Request[] = [];
  await tick(async (url, init) => {
    const r = new Request(url, init);
    requests.push(r);
    if (r.url.endsWith("/pulls/42"))
      return Response.json(pull, { headers: { etag: '"pr"' } });
    return Response.json(events, {
      headers: r.url.endsWith("page=1")
        ? { link: '<https://example.test>; rel="next"' }
        : { etag: '"events"' },
    });
  });
  assert.equal(requests.length, 3);
  assert.ok(
    requests.every(
      (r) =>
        r.url.startsWith("https://api.github.com/repos/org/project/") &&
        !r.headers.has("authorization") &&
        r.redirect === "manual",
    ),
  );
  const rows = await history();
  assert.deepEqual(
    rows.map((r) => r.kind),
    ["changes_requested", "closed", "committed", "reopened"],
  );
  assert.equal(rows[0].revision, head);
  assert.equal(rows[1].reason, "unknown");
  assert.doesNotMatch(
    JSON.stringify([rows, await current()]),
    /secret|private-user/,
  );
  assert.equal((await current()).github_id, "345");
  const notify = (updated_at: string, isPrivate = false) =>
    receiveGithubWebhook(store, "pull_request_review", {
      repository: { ...repo, private: isPrivate },
      pull_request: { ...pull, updated_at },
    });
  await notify("2026-01-01T00:00:00Z");
  await notify(at, true);
  assert.equal((await current()).notified_at, null);
  await notify(at);
  assert.equal(
    (await pool.query("SELECT anonymous_requests FROM lux_outcome_backlog"))
      .rows[0].anonymous_requests,
    requests.length,
  );
  const tags: string[] = [];
  await tick(async (_url, init) => {
    const tag = new Headers(init?.headers).get("If-None-Match");
    if (!tag) return Response.json(events);
    tags.push(tag);
    return new Response(null, { status: 304 });
  });
  assert.deepEqual(tags, ['"pr"']);
  await notify(at);
  assert.ok((await current()).due_at > Date.now());
  await due();
  const unchanged: string[] = [];
  await tick(async (url) => {
    unchanged.push(String(url));
    return new Response(null, { status: 304 });
  });
  assert.deepEqual(unchanged, [
    "https://api.github.com/repos/org/project/pulls/42",
  ]);
  await due();
  const merged = "2026-10-11T00:00:00Z";
  await tick(async (url) =>
    String(url).includes("/pulls/")
      ? Response.json({
          ...pull,
          state: "closed",
          updated_at: merged,
          closed_at: merged,
          merged_at: merged,
          merge_commit_sha: head,
        })
      : Response.json([
          { event: "merged", id: 4, created_at: merged, commit_id: head },
        ]),
  );
  assert.equal((await current()).state, "merged");
  assert.equal((await history()).length, 5);
  await due();
  await tick(async () => Response.json(pull));
  assert.equal((await current()).state, "merged");
  assert.equal((await current()).attempts, 1);
  await due();
  await tick(
    async () =>
      new Response(null, { status: 429, headers: { "retry-after": "120" } }),
  );
  assert.ok(
    (await pool.query(outcomeDueSql())).rows[0].greatest.getTime() >
      Date.now() + 110000,
  );
  assert.equal((await current()).attempts, 2);
});

test("budget, expired claims and deletion bound work during concurrent dispatch", async (t) => {
  const db = await performanceDatabase();
  t.after(db.close);
  const pool = db.pool;
  await pool.query(`INSERT INTO lux_outcome_pulls(owner,repository,number,context,discovery,fix)
 SELECT '__public_catalog__','org/project',i,'organic','unknown','unknown' FROM generate_series(1,10) i`);
  const tick = (request: typeof fetch) =>
    refreshOutcomes(pool, Date.now() + 5000, request);
  let calls = 0;
  await tick(async () => {
    calls++;
    return new Response(null, { status: 502 });
  });
  assert.equal(calls, 4);
  await pool.query("UPDATE lux_outcome_budget SET requests=47");
  const remove = async () => {
    calls++;
    await pool.query("DELETE FROM lux_outcome_pulls WHERE lease IS NOT NULL");
    return Response.json({ ...pull, number: 5 });
  };
  await Promise.all([tick(remove), tick(remove)]);
  assert.equal(calls, 5);
  assert.equal((await pool.query("SELECT FROM lux_outcome_pulls")).rowCount, 9);
  assert.equal(
    (await pool.query("SELECT FROM lux_outcome_decisions")).rowCount,
    0,
  );
});

test("a shorter timeline still reports decisions that moved to page one", async (t) => {
  const db = await performanceDatabase();
  t.after(db.close);
  const pool = db.pool;
  await pool.query(
    "INSERT INTO lux_outcome_pulls(owner,repository,number,context,discovery,fix) VALUES('__public_catalog__','org/project',42,'organic','unknown','unknown')",
  );
  const first = Array.from({ length: 100 }, () => ({ event: "commented" }));
  const tick = (request: typeof fetch) =>
    refreshOutcomes(pool, Date.now() + 5000, request);
  await tick(async (url) =>
    String(url).endsWith("/pulls/42")
      ? Response.json(pull)
      : String(url).endsWith("page=1")
        ? Response.json(first, { headers: { link: '<next>; rel="next"' } })
        : Response.json(first.slice(0, 5)),
  );
  await pool.query("UPDATE lux_outcome_pulls SET due_at=now()");
  await tick(async (url) =>
    String(url).endsWith("/pulls/42")
      ? Response.json(pull)
      : Response.json(
          String(url).endsWith("page=1")
            ? [...first.slice(0, 95), ...events.slice(0, 3)]
            : [],
        ),
  );
  assert.equal(
    (await pool.query("SELECT FROM lux_outcome_decisions")).rowCount,
    3,
  );
});

test("repository redirects require a public pull with the same immutable identity", async (t) => {
  const db = await performanceDatabase();
  t.after(db.close);
  const pool = db.pool;
  await pool.query(
    "INSERT INTO lux_outcome_pulls(owner,repository,number,github_id,context,discovery,fix) VALUES('__public_catalog__','org/old',42,345,'unknown','lux','lux')",
  );
  const reads: string[] = [];
  const tick = (id: number) =>
    refreshOutcomes(pool, Date.now() + 5000, async (url) => {
      const path = String(url);
      reads.push(path);
      if (path.endsWith("old/pulls/42"))
        return new Response(null, {
          status: 301,
          headers: {
            location: "https://api.github.com/repositories/951/pulls/42",
          },
        });
      if (path.endsWith("/pulls/42")) return Response.json({ ...pull, id });
      return Response.json(events);
    });
  await tick(500);
  assert.equal(
    (await pool.query("SELECT state FROM lux_outcome_pulls")).rows[0].state,
    null,
  );
  await pool.query("UPDATE lux_outcome_pulls SET due_at=now()");
  await tick(345);
  assert.equal(
    (await pool.query("SELECT state FROM lux_outcome_pulls")).rows[0].state,
    "open",
  );
  assert.ok(reads.some((p) => p.includes("org/project/issues/42/timeline")));
  assert.equal(
    (await pool.query("SELECT requests FROM lux_outcome_budget")).rows[0]
      .requests,
    reads.length,
  );
});

test("first lookup follows GitHub's numeric redirect only for the public base it names", async (t) => {
  const db = await performanceDatabase();
  t.after(db.close);
  const pool = db.pool;
  await pool.query(
    "INSERT INTO lux_outcome_pulls(owner,repository,number,context,discovery,fix) VALUES('__public_catalog__','org/old',42,'unknown','unknown','unknown')",
  );
  const tick = async (location: string, id: number, hidden = false) => {
    await pool.query("UPDATE lux_outcome_pulls SET due_at=now()");
    await refreshOutcomes(pool, Date.now() + 5000, async (url) => {
      if (String(url).endsWith("old/pulls/42"))
        return new Response(null, { status: 301, headers: { location } });
      if (String(url).endsWith("/pulls/42")) {
        assert.equal(url, "https://api.github.com/repositories/951/pulls/42");
        return Response.json({
          ...pull,
          base: { repo: { ...repo, id, private: hidden } },
        });
      }
      return Response.json(events);
    });
    return (await pool.query("SELECT * FROM lux_outcome_pulls")).rows[0];
  };
  const target = "https://api.github.com/repositories/951/pulls/42";
  assert.equal(
    (await tick(target.replace("api.github.com", "example.org"), 951))
      .github_id,
    null,
  );
  assert.equal((await tick(target, 950)).github_id, null);
  assert.equal((await tick(target, 951, true)).github_id, null);
  const result = await tick(target, 951);
  assert.equal(result.repository, "org/old");
  assert.equal(result.current_repository, "org/project");
  assert.equal(result.github_id, "345");
});

test("an external benchmark merge reaches stored rows and totals without a browser or webhook", async (t) => {
  const db = await performanceDatabase();
  t.after(db.close);
  const { pool } = db;
  const owner = "clerk:user_viewer";
  await pool.query(
    "INSERT INTO lux_operators(owner,role) VALUES($1,'viewer')",
    [owner],
  );
  const store = new PostgresStore(owner, pool);
  await pool.query(`WITH tracked AS (
    INSERT INTO lux_outcome_pulls(owner,repository,number,context,discovery,fix,state,checked_at,due_at,pull_etag)
    VALUES('__public_catalog__','org/project',42,'organic','unknown','unknown','open',now()-interval '3 minutes',now()+interval '12 hours','"open"') RETURNING id
  ) INSERT INTO lux_benchmark_results(pull_id,result,title,author) SELECT id,'confirmed','Leap day','casey' FROM tracked`);
  assert.equal(benchmarkTotals(await readBenchmarks(store)).pending, 1);
  assert.ok(
    (await pool.query(outcomeDueSql())).rows.some(
      (r) => r.greatest <= new Date(),
    ),
  );
  let reads = 0;
  const merged = "2026-10-10T18:01:00Z";
  const tick = () =>
    refreshOutcomes(pool, Date.now() + 5000, async (url, init) => {
      if (String(url).includes("/timeline")) return Response.json([]);
      reads++;
      assert.equal(new Headers(init?.headers).get("if-none-match"), '"open"');
      return Response.json({
        ...pull,
        state: "closed",
        updated_at: merged,
        merged_at: merged,
        closed_at: merged,
        merge_commit_sha: head,
      });
    });
  await Promise.all([tick(), tick()]);
  await tick();
  assert.equal(reads, 1);
  const data = await readBenchmarks(store);
  assert.equal(data.results[0]?.pull?.state, "merged");
  assert.equal(benchmarkTotals(data).merged, 1);
  assert.equal(benchmarkTotals(data).pending, 0);
  assert.equal(benchmarkTotals(data).median, 60000);
  assert.equal((await pool.query(outcomeDueSql())).rowCount, 0);
});
