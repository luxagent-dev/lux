import assert from "node:assert/strict";
import { test } from "node:test";
import type { BenchmarkPullDetail } from "../src/benchmark-pull.ts";
import { benchmarksAPI } from "../src/benchmarks.ts";
import { PostgresStore } from "../src/postgres.ts";
import { seal } from "../src/secrets.ts";
import { withWorkspaceRequest } from "../src/workspace-request.ts";
import {
  pullUrl,
  placeUrl,
  profileUrl,
  readPlace,
  treeUrl,
} from "../web/benchmark-links.tsx";
import { performanceDatabase } from "./performance-database.ts";

test("the live pull request is public, checked and never given to an agent", async (t) => {
  const db = await performanceDatabase();
  t.after(db.close);
  const { pool } = db;
  const viewer = "clerk:user_pullviewer";
  await pool.query(
    "INSERT INTO lux_operators(owner,role) VALUES($1,'viewer')",
    [viewer],
  );
  const { rows } = await pool.query(
    `WITH p AS (INSERT INTO lux_outcome_pulls(owner,repository,number,github_id,context,discovery,fix,state)
       VALUES('__public_catalog__','studio/calendar',42,345,'organic','lux','unknown','open') RETURNING id)
     INSERT INTO lux_benchmark_results(result,pull_id,title,author)
     SELECT 'unchecked',id,'Keep leap day','casey-example' FROM p RETURNING id::text`,
  );
  const live = {
    id: 345,
    number: 42,
    body: "Invented",
    user: { login: "casey-example", type: "User" },
    commits: 2,
    additions: 1,
    deletions: 0,
    changed_files: 21,
    head: { ref: "fix/leap", sha: "a".repeat(40), repo: null as unknown },
    base: {
      ref: "main",
      repo: { full_name: "studio/calendar", private: false },
    },
  };
  let status = 200;
  let headers: Record<string, string> = {};
  // What GitHub does just before it answers.
  let before = (_input: string, _init?: RequestInit) => {};
  const sent: [string, boolean][] = [];
  t.mock.method(
    globalThis,
    "fetch",
    async (input: string, init?: RequestInit) => {
      const signed = new Headers(init?.headers).has("authorization");
      sent.push([new URL(input).pathname, signed]);
      before(input, init);
      // GitHub ended this token before the time Lux recorded.
      if (signed) return new Response("SECRET", { status: 401 });
      return status !== 200
        ? new Response("SECRET", { status, headers })
        : Response.json(
            input.includes("/files")
              ? Array.from(
                  { length: input.endsWith("=1") ? 20 : 1 },
                  (_, i) => ({
                    filename: `src/${i}.ts`,
                    status: "added",
                    additions: 1,
                    deletions: 0,
                    patch: i ? "@@ -0,0 +1 @@\n+a" : "x".repeat(64_001),
                  }),
                )
              : live,
          );
    },
  );
  const call = (actor: string, query = "", token = false) => {
    const path = `/api/operator/benchmarks/results/${rows[0].id}/pull`;
    const request = new Request(`http://localhost${path}${query}`);
    return withWorkspaceRequest(request, actor, undefined, () =>
      benchmarksAPI(
        request,
        new PostgresStore(actor, pool),
        path,
        token ? { owner: actor, id: "api", scopes: ["observe"] } : undefined,
      ),
    );
  };
  const read = async (query?: string) =>
    (await (await call(viewer, query))!.json()) as BenchmarkPullDetail;
  await assert.rejects(call("clerk:user_other"), /Operator access/);
  await assert.rejects(call(viewer, "", true), /in Admin/);
  await assert.rejects(call(viewer, "?files=0"));
  const detail = await read();
  assert.deepEqual(
    [detail.description, detail.branchRepository, detail.files, detail.hasMore],
    ["Invented", null, [], false],
  );
  const first = await read("?files=1");
  assert.deepEqual([first.files.length, first.hasMore], [20, true]);
  // A huge patch is left out, and the page links to GitHub instead.
  assert.equal(first.files[0]!.patch, undefined);
  assert.equal((await read("?files=2")).hasMore, false);

  // A push while Lux reads would label one version's lines with the other's
  // commit, so it reads again.
  const pushed = "b".repeat(40);
  before = (input) => {
    if (input.includes("/files")) live.head.sha = pushed;
  };
  const moved = await read("?files=1");
  assert.deepEqual([moved.sha, moved.files.length], [pushed, 20]);
  let pushes = 0;
  before = (input) => {
    if (input.includes("/files")) live.head.sha = `${++pushes}`.padEnd(40, "c");
  };
  await assert.rejects(call(viewer, "?files=1"), /couldn't read these files/);
  before = () => {};

  // A token GitHub turns away must not hide a public pull request.
  process.env.LUX_ENCRYPTION_KEY ||= Buffer.alloc(32, 7).toString("base64");
  const admin = "clerk:user_pulladmin";
  await pool.query("INSERT INTO lux_operators(owner,role) VALUES($1,'admin')", [
    admin,
  ]);
  await pool.query(
    `INSERT INTO lux_github_installations(owner,installation_id,account_login,github_user_id,access_box,expires_at)
     VALUES($1,9,'example',1,$2,now()+interval '1 hour')`,
    [admin, seal("test-token", `${admin}:9:github:access`)],
  );
  const connection = process.env.LUX_OUTCOME_GITHUB_CONNECTION;
  process.env.LUX_OUTCOME_GITHUB_CONNECTION = `${admin}/9`;
  t.after(() => {
    if (connection === undefined)
      delete process.env.LUX_OUTCOME_GITHUB_CONNECTION;
    else process.env.LUX_OUTCOME_GITHUB_CONNECTION = connection;
  });
  sent.length = 0;
  assert.equal((await read()).description, "Invented");
  const path = "/repos/studio/calendar/pulls/42";
  assert.deepEqual(sent, [
    [path, true],
    [path, false],
  ]);
  live.base.repo.private = true;
  await assert.rejects(call(viewer), /no longer shows/);
  delete process.env.LUX_OUTCOME_GITHUB_CONNECTION;

  await assert.rejects(call(viewer), /no longer shows/);
  live.base.repo.private = false;
  live.id = 346;
  await assert.rejects(call(viewer), /no longer shows/);
  for (const [code, message] of [
    [404, /no longer shows/],
    [502, /didn't answer/],
    [403, /limiting/],
  ] as const) {
    status = code;
    headers = code === 403 ? { "retry-after": "120" } : {};
    await assert.rejects(call(viewer), (error: Error) => {
      assert.match(error.message, message);
      assert(!error.message.includes("SECRET"));
      return true;
    });
  }
});

test("an address keeps the whole list and names one place on GitHub", () => {
  const place = readPlace(
    new URLSearchParams(
      "prs&verified&pr=7&tab=files&q=leap day&author=a&author=b&status=open&repo=x/y&since=7",
    ),
  );
  assert.deepEqual(
    readPlace(new URLSearchParams(placeUrl(place).slice(1))),
    place,
  );
  assert.equal(placeUrl({}), "?prs");
  assert.equal(readPlace(new URLSearchParams("since=constructor")).since, "");
  assert.equal(
    readPlace(new URLSearchParams("unconfirmed")).view,
    "unconfirmed",
  );
  assert.equal(profileUrl("helper[bot]"), "https://github.com/apps/helper");
  assert.equal(
    treeUrl("x/y", "fix/#1 & more"),
    "https://github.com/x/y/tree/fix/%231%20%26%20more",
  );
  assert.equal(
    pullUrl("x/y", 3, "/commits"),
    "https://github.com/x/y/pull/3/commits",
  );
});
