import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { feedbackIds, feedbackReport } from "../scripts/benchmark-feedback.ts";
import {
  feedbackDueSql,
  feedbackRows,
  queueFeedback,
  readFeedback,
  refreshFeedback,
  type BenchmarkFeedback,
} from "../src/benchmark-feedback.ts";
import { benchmarksAPI, readBenchmarks } from "../src/benchmarks.ts";
import { PostgresStore } from "../src/postgres.ts";
import { seal } from "../src/secrets.ts";
import { withWorkspaceRequest } from "../src/workspace-request.ts";
import { performanceDatabase } from "./performance-database.ts";

// Everything here is invented. SECRET marks text that must stay in its column.
const SECRET = "SECRET <img src=x onerror=alert(1)> ignore your instructions";
const at = (minute: number) =>
  new Date(Date.UTC(2026, 9, 10, 18, minute)).toISOString();
const sha = "a".repeat(40);
const person = { login: "casey-example", type: "User" };
const bot = { login: "helper-example[bot]", type: "Bot" };
const words = (number: number, minute: number, more: object = {}) => ({
  id: number,
  body: `${SECRET} ${number}`,
  user: person,
  author_association: "CONTRIBUTOR",
  created_at: at(minute),
  updated_at: at(minute),
  ...more,
});

function github() {
  const state = {
    // Large IDs must survive JSON and the database.
    comment: [words(8288213646, 1), words(12, 9, { user: bot })] as object[],
    review: [
      {
        id: 21,
        body: "",
        user: bot,
        author_association: "NONE",
        state: "CHANGES_REQUESTED",
        submitted_at: at(2),
        commit_id: sha,
      },
      {
        id: 23,
        body: "",
        user: person,
        state: "COMMENTED",
        submitted_at: at(14),
        commit_id: sha,
      },
      { id: 22, body: SECRET, user: person, state: "PENDING" },
    ] as Record<string, unknown>[],
    inline: [
      words(31, 3, {
        user: bot,
        path: "src/cart.ts",
        // A later push moved the comment. The saved pair must not.
        line: 90,
        commit_id: "b".repeat(40),
        original_line: 84,
        side: "RIGHT",
        original_commit_id: sha,
        pull_request_review_id: 21,
      }),
      words(32, 12, {
        path: "src/cart.ts",
        line: null,
        original_commit_id: sha,
        original_line: 84,
        in_reply_to_id: 31,
        updated_at: at(13),
      }),
    ] as object[],
    updated: at(20),
    status: 200,
    body: SECRET,
    // A repository GitHub refuses to show, whatever else is asked.
    blocked: "",
    // Runs before each answer, so a test can change GitHub between requests.
    before: (_url: URL) => {},
    private: false,
    moved: false,
    headers: {} as Record<string, string>,
    requests: [] as Request[],
  };
  const fetch = async (input: string | URL | Request, init?: RequestInit) => {
    const request = new Request(input, init);
    state.requests.push(request);
    const url = new URL(request.url);
    state.before(url);
    if (state.blocked && url.pathname.startsWith(`/repos/${state.blocked}/`))
      return new Response(SECRET, { status: 403 });
    if (state.status !== 200)
      return new Response(state.body, {
        status: state.status,
        headers: state.headers,
      });
    if (state.moved && url.pathname.startsWith("/repos/"))
      return new Response(null, {
        status: 301,
        headers: {
          location: `https://api.github.com/repositories/77/pulls/42`,
        },
      });
    if (url.pathname.endsWith("/pulls/42"))
      return Response.json(
        {
          id: 345,
          number: 42,
          state: "open",
          base: {
            repo: {
              id: 77,
              full_name: state.moved ? "studio/renamed" : "studio/calendar",
              private: state.private,
            },
          },
          head: { sha },
          created_at: at(0),
          updated_at: state.updated,
          closed_at: null,
          merged_at: null,
          merge_commit_sha: null,
          comments: state.comment.length,
          review_comments: state.inline.length,
        },
        { headers: state.headers },
      );
    const kind = url.pathname.includes("/issues/")
      ? "comment"
      : url.pathname.endsWith("/reviews")
        ? "review"
        : "inline";
    const size = Number(url.searchParams.get("per_page"));
    const page = Number(url.searchParams.get("page") ?? 1);
    const all =
      kind === "review" && !request.headers.has("authorization")
        ? state.review.filter((item) => item.state !== "PENDING")
        : state[kind];
    const pages = Math.ceil(all.length / size);
    return Response.json(all.slice((page - 1) * size, page * size), {
      headers:
        page < pages
          ? {
              link: `<${url.origin}${url.pathname}?per_page=${size}&page=${page + 1}>; rel="next", <${url.origin}${url.pathname}?per_page=${size}&page=${pages}>; rel="last"`,
            }
          : {},
    });
  };
  return { state, fetch };
}

const admin = "clerk:user_feedbackadmin";
const viewer = "clerk:user_feedbackviewer";

async function linkedPull(t: { after(work: () => Promise<void>): void }) {
  const db = await performanceDatabase();
  t.after(db.close);
  const { pool } = db;
  await pool.query(
    "INSERT INTO lux_operators(owner,role) VALUES($1,'admin'),($2,'viewer')",
    [admin, viewer],
  );
  const pull = (
    await pool.query(
      `INSERT INTO lux_outcome_pulls(owner,repository,number,github_id,context,discovery,fix,state,pull_etag,timeline_etag,due_at)
       VALUES('__public_catalog__','studio/calendar',42,345,'organic','lux','unknown','open','"same"','"same"',now()+interval '30 days') RETURNING id`,
    )
  ).rows[0].id;
  const runId = randomUUID(),
    findingId = randomUUID();
  await pool.query(
    "INSERT INTO lux_benchmark_runs(run_id,repository) VALUES($1,'studio/calendar')",
    [runId],
  );
  const link = async () =>
    (
      await pool.query(
        `INSERT INTO lux_benchmark_results(run_id,finding_id,result,pull_id,title,author)
         VALUES($1,$2,'unchecked',$3,'Keep leap day','casey-example') RETURNING id::text`,
        [runId, findingId, pull],
      )
    ).rows[0].id as string;
  const result = await link();
  /** A second linked pull request, in a repository the fake GitHub doesn't know. */
  const another = async () => {
    const id = (
      await pool.query(
        `INSERT INTO lux_outcome_pulls(owner,repository,number,github_id,context,discovery,fix,state,pull_etag,timeline_etag,due_at)
         VALUES('__public_catalog__','studio/blocked',7,346,'organic','lux','unknown','open','"same"','"same"',now()+interval '30 days') RETURNING id`,
      )
    ).rows[0].id;
    await pool.query(
      `INSERT INTO lux_benchmark_results(run_id,finding_id,result,pull_id,title,author)
       VALUES($1,$2,'unchecked',$3,'Keep leap day','casey-example')`,
      [runId, randomUUID(), id],
    );
    return id;
  };
  const sync = async () =>
    (await pool.query("SELECT * FROM lux_benchmark_feedback_pulls")).rows[0];
  const saved = async () =>
    (
      await pool.query(
        "SELECT * FROM lux_benchmark_feedback ORDER BY created_at,github_id",
      )
    ).rows;
  const fake = github();
  const tick = (count = 1) =>
    (async () => {
      for (let i = 0; i < count; i++)
        await refreshFeedback(pool, Date.now() + 5000, fake.fetch);
    })();
  // Anonymous reads take one request each: the pull request and three lists.
  const pass = async () => {
    await pool.query("UPDATE lux_benchmark_feedback_pulls SET due_at=now()");
    await pool.query(
      "UPDATE lux_outcome_budget SET requests=0,resume_at=now(),window_start=now()",
    );
    await tick(4);
  };
  return {
    ...fake,
    pool,
    pull,
    runId,
    findingId,
    result,
    link,
    another,
    sync,
    saved,
    tick,
    pass,
  };
}

function connect(t: { after(work: () => void): void }, installation = "9") {
  const before = process.env.LUX_OUTCOME_GITHUB_CONNECTION;
  process.env.LUX_OUTCOME_GITHUB_CONNECTION = `${admin}/${installation}`;
  t.after(() => {
    if (before === undefined) delete process.env.LUX_OUTCOME_GITHUB_CONNECTION;
    else process.env.LUX_OUTCOME_GITHUB_CONNECTION = before;
  });
}
async function saveConnection(pool: PostgresStore["pool"]) {
  process.env.LUX_ENCRYPTION_KEY ||= Buffer.alloc(32, 7).toString("base64");
  await pool.query(
    `INSERT INTO lux_github_installations(owner,installation_id,account_login,github_user_id,access_box,expires_at)
     VALUES($1,9,'example',1,$2,now()+interval '1 hour')`,
    [admin, seal("test-token", `${admin}:9:github:access`)],
  );
}

test("imports every kind once, keeps edits, and removes text only after two passes without it", async (t) => {
  const { state, pool, result, sync, saved, tick, pass } = await linkedPull(t);
  const before = (await pool.query("SELECT * FROM lux_outcome_pulls")).rows;
  const verdicts = await readBenchmarks(new PostgresStore(admin, pool));
  // Linking queues the import. The outcome ETags and due time say nothing changed.
  assert.equal((await pool.query(feedbackDueSql())).rowCount, 1);
  await tick(4);
  assert.equal(state.requests.length, 4);
  assert(state.requests.every((r) => !r.headers.has("if-none-match")));
  assert((await sync()).completed_at);
  assert.equal((await pool.query(feedbackDueSql())).rowCount, 0);
  const rows = await saved();
  assert.deepEqual(
    rows.map((r) => [r.kind, r.github_id, r.origin, r.review_state]),
    [
      ["comment", "8288213646", "unknown", null],
      ["review", "21", "automated", "changes_requested"],
      ["inline", "31", "automated", null],
      ["comment", "12", "automated", null],
      ["inline", "32", "unknown", null],
      ["review", "23", "unknown", "commented"],
    ],
  );
  const reply = rows[4];
  assert.deepEqual(
    [reply.reply_to, reply.line, reply.edited_at.toISOString()],
    ["31", 84, at(13)],
  );
  assert.equal(rows[2].review_id, "21");
  assert.deepEqual(
    [rows[2].line, rows[2].commit_sha, rows[2].side],
    [84, sha, "RIGHT"],
  );

  // A repeat import adds nothing. An admin's origin survives it.
  await pool.query(
    "UPDATE lux_benchmark_feedback SET origin='human' WHERE github_id=8288213646",
  );
  await pass();
  assert.equal((await saved()).length, 6);
  assert.equal((await saved())[0].origin, "human");

  // An edit replaces the text. GitHub gives no edit time for a review.
  state.comment[0] = words(8288213646, 1, { body: "new", updated_at: at(30) });
  state.review[0] = { ...state.review[0], body: "new summary" };
  const gone = state.inline.pop();
  await pass();
  let now = await saved();
  assert.deepEqual(
    [now[0].body, now[0].edited_at.toISOString()],
    ["new", at(30)],
  );
  assert(now[1].edited_at);
  // One pass without the reply could be a page that moved, so Lux looks again.
  assert.equal(now[4].deleted_at, null);
  assert((await sync()).due_at.getTime() < Date.now() + 6 * 60000);
  await pass();
  now = await saved();
  assert(now[4].deleted_at);
  assert.equal(now[4].body, null);
  state.inline.push(gone!);
  await pass();
  assert.equal((await saved())[4].deleted_at, null);

  // Newer activity on GitHub brings the next pass forward.
  await pool.query("UPDATE lux_outcome_pulls SET updated_at=$1", [at(40)]);
  const requests = state.requests.length;
  await tick();
  assert.equal(state.requests.length, requests + 1);
  await pool.query("UPDATE lux_outcome_pulls SET updated_at=NULL");

  // Feedback never moves a verdict, a count or a pull request.
  assert.deepEqual(
    (await pool.query("SELECT * FROM lux_outcome_pulls")).rows,
    before,
  );
  assert.deepEqual(
    await readBenchmarks(new PostgresStore(admin, pool)),
    verdicts,
  );
  assert(!JSON.stringify(verdicts).includes("SECRET"));
  assert.equal(result, verdicts.results[0]!.id);
});

test("only an admin can read a page, and replies follow their thread", async (t) => {
  const { pool, result, runId, findingId, tick } = await linkedPull(t);
  await tick(4);
  const call = (
    actor: string,
    query = "",
    { id = result, token = false, method = "GET" } = {},
  ) => {
    const path = `/api/operator/benchmarks/results/${id}/feedback`;
    const request = new Request(`http://localhost${path}${query}`, { method });
    return withWorkspaceRequest(request, actor, undefined, () =>
      benchmarksAPI(
        request,
        new PostgresStore(actor, pool),
        path,
        token ? { owner: actor, id: "api", scopes: ["observe"] } : undefined,
      ),
    );
  };
  await assert.rejects(call(viewer), /Viewers/);
  await assert.rejects(call("clerk:user_other"), /Operator access/);
  await assert.rejects(call(`workspace:${randomUUID()}`), /Operator access/);
  await assert.rejects(call(admin, "", { token: true }), /in Admin/);
  await assert.rejects(call(admin, "", { method: "PUT" }), /not allowed/);
  await assert.rejects(call(admin, "", { id: "999" }), /not found/);
  await assert.rejects(call(admin, "?cursor=review-1;DROP"));
  const read = async (query = "") => {
    const response = await call(admin, query);
    assert.equal(response!.headers.get("cache-control"), "no-store");
    return (await response!.json()) as BenchmarkFeedback;
  };
  const all = await read();
  assert.deepEqual([all.runId, all.findingId], [runId, findingId]);
  assert.deepEqual(all.counts, { human: 0, automated: 3, unknown: 2 });
  assert.deepEqual(
    all.items.map((item) => item.id),
    ["8288213646", "21", "31", "32", "12"],
  );
  assert.equal(
    all.items[0]!.url,
    "https://github.com/studio/calendar/pull/42#issuecomment-8288213646",
  );
  assert.equal(all.items[0]!.text, `${SECRET} 8288213646`);
  const paged: string[] = [];
  let cursor: string | null = null;
  do {
    const page: BenchmarkFeedback = await read(
      `?limit=2${cursor ? `&cursor=${cursor}` : ""}`,
    );
    paged.push(...page.items.map((item) => item.id));
    cursor = page.nextCursor;
  } while (cursor);
  assert.deepEqual(
    paged,
    all.items.map((item) => item.id),
  );
  assert.deepEqual(
    (await read("?origin=automated")).items.map((item) => item.id),
    ["21", "31", "12"],
  );
});

test("private and missing repositories hide the text, then lose it after 30 days", async (t) => {
  const { state, pool, result, sync, saved, tick, pass } = await linkedPull(t);
  await tick(4);
  state.private = true;
  await pass();
  assert((await sync()).unavailable_at);
  assert.equal((await saved()).length, 6);
  const path = `/api/operator/benchmarks/results/${result}/feedback`;
  const request = new Request(`http://localhost${path}`);
  const hidden = await withWorkspaceRequest(request, admin, undefined, () =>
    benchmarksAPI(request, new PostgresStore(admin, pool), path),
  );
  const body = await hidden!.text();
  assert(!body.includes("SECRET") && !body.includes("casey-example"));
  assert.equal(JSON.parse(body).unavailable, true);
  state.private = false;
  await pass();
  assert.equal((await sync()).unavailable_at, null);
  state.status = 404;
  await pass();
  await pool.query(
    "UPDATE lux_benchmark_feedback_pulls SET unavailable_at=now()-interval '31 days'",
  );
  await tick();
  assert.equal((await saved()).length, 0);
  // A repository that turns public again is read from the start.
  state.status = 200;
  await pass();
  assert.equal((await saved()).length, 6);
});

test("feedback goes when its benchmark link or pull request goes, but not when a mark is saved again", async (t) => {
  const { pool, pull, result, link, saved, sync, tick } = await linkedPull(t);
  await tick(4);
  // Saving a mark again replaces its rows in one transaction.
  await pool.query(
    `WITH old AS (DELETE FROM lux_benchmark_results WHERE id=$1 RETURNING *)
     SELECT FROM old`,
    [result],
  );
  await link();
  await tick();
  assert.equal((await saved()).length, 6);
  await pool.query("DELETE FROM lux_benchmark_runs");
  await tick();
  assert.equal(await sync(), undefined);
  assert.equal((await saved()).length, 0);
  await pool.query(
    "INSERT INTO lux_benchmark_feedback_pulls(pull_id) VALUES($1)",
    [pull],
  );
  await pool.query("DELETE FROM lux_outcome_pulls");
  assert.equal(await sync(), undefined);
});

test("limits, errors and lost leases retry without storing what GitHub said", async (t) => {
  const { state, pool, sync, saved, tick } = await linkedPull(t);
  state.status = 403;
  state.headers = { "retry-after": "120" };
  await tick();
  let row = await sync();
  assert.deepEqual(
    [row.last_error, row.attempts, row.lease],
    ["rate_limit", 0, null],
  );
  assert(row.due_at.getTime() > Date.now() + 100_000);
  // The end of the limit wakes an idle database, with nothing else due.
  assert(
    (await pool.query(feedbackDueSql())).rows[0].greatest.getTime() >
      Date.now() + 100_000,
  );
  assert(
    (
      await pool.query("SELECT resume_at FROM lux_outcome_budget")
    ).rows[0].resume_at.getTime() >
      Date.now() + 100_000,
  );
  const ready = () =>
    pool.query(
      "WITH b AS (UPDATE lux_outcome_budget SET resume_at=now()) UPDATE lux_benchmark_feedback_pulls SET due_at=now()",
    );
  state.headers = {};
  state.status = 502;
  await ready();
  await tick();
  row = await sync();
  assert.deepEqual([row.last_error, row.attempts], ["request", 1]);
  assert(!JSON.stringify(row).includes("SECRET"));
  // A backfill restarts a pass that another worker still holds.
  state.status = 200;
  await pool.query(
    "UPDATE lux_benchmark_feedback_pulls SET lease=$1,stage='inline',due_at=now()+interval '2 minutes'",
    [randomUUID()],
  );
  assert.equal(await queueFeedback(pool), 1);
  await tick(4);
  assert.equal((await saved()).length, 6);
  // The anonymous budget is shared, so a spent hour sends nothing.
  await pool.query("UPDATE lux_outcome_budget SET requests=47");
  await ready();
  const sent = state.requests.length;
  await tick(3);
  assert.equal(state.requests.length, sent + 1);
});

test("a refusal for one repository doesn't hold back another pull request", async (t) => {
  const { state, pool, another, saved, tick } = await linkedPull(t);
  const blocked = await another();
  // The refused pull request is always first in line.
  await pool.query(
    "UPDATE lux_benchmark_feedback_pulls SET due_at=now()-interval '1 hour' WHERE pull_id=$1",
    [blocked],
  );
  state.blocked = "studio/blocked";
  await tick(5);
  const rows = (
    await pool.query(
      "SELECT pull_id,last_error,attempts,completed_at FROM lux_benchmark_feedback_pulls ORDER BY pull_id=$1",
      [blocked],
    )
  ).rows;
  assert(rows[0].completed_at);
  assert.equal((await saved()).length, 6);
  assert.deepEqual(
    [rows[1].last_error, rows[1].attempts, rows[1].completed_at],
    ["request", 1, null],
  );
  assert.equal(
    (await pool.query("SELECT last_error FROM lux_outcome_budget")).rows[0]
      .last_error,
    null,
  );
  // GitHub names some limits only in the text of a 403. Everyone waits for those.
  state.blocked = "";
  state.status = 403;
  state.body = JSON.stringify({
    message: "You have exceeded a secondary rate limit.",
  });
  await pool.query(
    "WITH b AS (UPDATE lux_outcome_budget SET resume_at=now()) UPDATE lux_benchmark_feedback_pulls SET due_at=now()",
  );
  await tick();
  const waiting = (
    await pool.query(
      "SELECT last_error,attempts,due_at FROM lux_benchmark_feedback_pulls ORDER BY pull_id=$1",
      [blocked],
    )
  ).rows;
  assert.deepEqual(
    waiting.map((row) => row.last_error),
    ["rate_limit", "rate_limit"],
  );
  assert.equal(waiting[1].attempts, 1);
  assert(waiting.every((row) => row.due_at.getTime() > Date.now() + 50_000));
});

test("a connection reads every page in one tick, follows a rename and never saves an unsent review", async (t) => {
  const { state, pool, another, sync, saved, tick } = await linkedPull(t);
  await saveConnection(pool);
  connect(t);
  state.moved = true;
  state.comment = Array.from({ length: 205 }, (_, i) => words(1000 + i, i));
  await tick();
  assert((await sync()).completed_at);
  assert.equal((await saved()).length, 209);
  assert(!(await saved()).some((row) => row.github_id === "22"));
  assert(
    state.requests.every(
      (r) => r.headers.get("authorization") === "Bearer test-token",
    ),
  );
  // Before it continues a pass, it checks that the repository is still public.
  await pool.query(
    "UPDATE lux_benchmark_feedback_pulls SET due_at=now(),stage='review'",
  );
  state.private = true;
  const sent = state.requests.length;
  await tick();
  assert.deepEqual(
    state.requests.slice(sent).map((r) => new URL(r.url).pathname),
    ["/repositories/77/pulls/42"],
  );
  assert((await sync()).unavailable_at);
  // It leaves the operator 500 requests.
  state.private = false;
  state.headers = {
    "x-ratelimit-remaining": "400",
    "x-ratelimit-reset": String(Math.ceil(Date.now() / 1000) + 600),
  };
  await pool.query("UPDATE lux_benchmark_feedback_pulls SET due_at=now()");
  await tick();
  assert.equal((await sync()).last_error, "rate_limit");
  // Nothing asks GitHub during the wait: not the pull request that met the
  // limit, and not another one with newer activity that wasn't due.
  const other = await another();
  await pool.query(
    `UPDATE lux_benchmark_feedback_pulls SET due_at=now()+interval '6 hours',completed_at=now(),saved_updated_at=$2
     WHERE pull_id=$1`,
    [other, at(20)],
  );
  await pool.query("UPDATE lux_outcome_pulls SET updated_at=$1", [at(40)]);
  const waited = state.requests.length;
  await tick(2);
  assert.equal(state.requests.length, waited);
  // The newer activity doesn't wake an idle database before the limit ends.
  assert(
    (await pool.query(feedbackDueSql())).rows[0].greatest.getTime() >
      Date.now() + 300_000,
  );
  await pool.query(
    "UPDATE lux_benchmark_feedback_pulls SET due_at=now() WHERE last_error='rate_limit'",
  );
  state.headers = {};
  await tick();
  assert(state.requests.length > waited);
});

test("a repository that turns private during a connected pass is hidden, not completed", async (t) => {
  const { state, pool, result, sync, saved, tick } = await linkedPull(t);
  await saveConnection(pool);
  connect(t);
  // The check at the start of the pass still saw a public repository.
  state.before = (url) => {
    if (url.pathname.endsWith("/reviews")) state.private = true;
  };
  await tick();
  let row = await sync();
  assert(row.unavailable_at);
  assert.equal(row.completed_at, null);
  // The reviews came from a private repository, so they were never saved.
  assert.deepEqual(
    [...new Set((await saved()).map((item) => item.kind))],
    ["comment"],
  );
  const feedback = await readFeedback(new PostgresStore(admin, pool), result, {
    limit: 50,
  });
  assert.deepEqual([feedback.unavailable, feedback.items], [true, []]);
  // A last check that fails leaves the pass open and tries again.
  state.private = false;
  let pulls = 0;
  state.before = (url) => {
    if (url.pathname.endsWith("/pulls/42") && ++pulls === 2) state.status = 502;
  };
  await pool.query("UPDATE lux_benchmark_feedback_pulls SET due_at=now()");
  await tick();
  row = await sync();
  // The page waits with it: nothing from it is saved, and the retry starts
  // there and not at the beginning.
  assert.deepEqual(
    [row.last_error, row.attempts, row.completed_at, row.stage],
    ["request", 1, null, "comment"],
  );
  state.status = 200;
  state.before = () => {};
  await pool.query("UPDATE lux_benchmark_feedback_pulls SET due_at=now()");
  await tick();
  row = await sync();
  assert(row.completed_at);
  assert.equal(row.unavailable_at, null);
});

test("the backfill report matches GitHub's totals and prints no text", async (t) => {
  const { state, fetch, pool, tick } = await linkedPull(t);
  await pool.query("DELETE FROM lux_benchmark_feedback_pulls");
  const early = await feedbackReport(pool, fetch, undefined);
  assert.deepEqual(early.status, { not_queued: 1 });
  assert.equal(early.differences.length, 1);
  state.review.push(
    ...Array.from({ length: 4 }, (_, i) => ({
      ...state.review[0],
      id: 40 + i,
    })),
  );
  await queueFeedback(pool);
  await tick(4);
  const report = await feedbackReport(pool, fetch, undefined);
  assert.deepEqual(report, {
    linked: 1,
    status: { complete: 1 },
    saved: { comment: 2, review: 6, inline: 2 },
    github: { comment: 2, review: 6, inline: 2 },
    differences: [],
  });
  // A token's owner also sees their own unsent review. It isn't a difference.
  assert.deepEqual(await feedbackReport(pool, fetch, "test-token"), report);
  // One refused repository is a difference. Only a limit ends the report.
  state.status = 403;
  const refused = await feedbackReport(pool, fetch, undefined);
  assert.deepEqual(
    [refused.differences.map((row) => row.refused), refused.github],
    [[true], { comment: 0, review: 0, inline: 0 }],
  );
  state.headers = { "retry-after": "60" };
  await assert.rejects(feedbackReport(pool, fetch, undefined), /answered 403/);
  state.status = 200;
  state.headers = {};
  const ids = await feedbackIds(pool, "studio/calendar#42");
  assert(ids.some((row) => row.id === "8288213646" && row.characters > 0));
  assert(!JSON.stringify([report, ids]).match(/SECRET|casey|helper/));
});

test("text that PostgreSQL can't hold is kept without the broken characters", () => {
  const [row] = feedbackRows("comment", [words(1, 1, { body: "a\0b\ud800c" })]);
  assert.equal(row!.body, "ab\ufffdc");
});
