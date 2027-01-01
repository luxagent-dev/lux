import { notifyPull } from "../src/outcome-github.ts";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { benchmarksAPI, readBenchmarks } from "../src/benchmarks.ts";
import { refreshOutcomes, outcomeDueSql } from "../src/outcome-refresh.ts";
import { PostgresStore } from "../src/postgres.ts";
import { withWorkspaceRequest } from "../src/workspace-request.ts";
import { performanceDatabase } from "./performance-database.ts";

for (const phase of [
  "leased pull read",
  "leased merged timeline",
  "merged timeline backoff",
])
  test(`marking during ${phase} wakes the linker`, async (t) => {
    const history = phase !== "leased pull read";
    const db = await performanceDatabase();
    t.after(db.close);
    const { pool } = db;
    const owner = "clerk:user_operator",
      repository = "studio/calendar",
      id = randomUUID(),
      findingId = randomUUID(),
      repair = randomUUID(),
      sha = "a".repeat(40),
      at = "2026-01-01T00:00:00Z";
    const store = new PostgresStore(owner, pool);
    await pool.query(
      "INSERT INTO lux_operators(owner,role) VALUES($1,'admin')",
      [owner],
    );
    await pool.query(
      "INSERT INTO lux_records(owner,kind,id,data) VALUES($1,'run',$2,$3),($1,'finding',$4,$5),($1,'run',$6,$7)",
      [
        owner,
        id,
        {
          id,
          state: "completed",
          phase: "explore",
          createdAt: at,
          investigation: { repository },
          snapshot: {
            agent: { mode: "vanilla", maxMinutes: 10, maxCostCents: 50 },
            project: { id: randomUUID() },
          },
        },
        findingId,
        { id: findingId, runId: id },
        repair,
        { id: repair, repair: { findingId, repository } },
      ],
    );
    await pool.query(
      `WITH p AS (INSERT INTO lux_outcome_pulls(owner,repository,number,github_id,context,discovery,fix,state,history_due,updated_at,merged_at)
 VALUES($1,$2,1,1,'unknown','lux','lux',$3,$4,$5,$6) RETURNING id)
 INSERT INTO lux_outcome_publications(owner,pull_id,run_id,finding_id,discovery_run_id,revision,commit_sha)
 SELECT $1,id,$7,$8,$9,1,$10 FROM p`,
      [
        owner,
        repository,
        history ? "merged" : "open",
        history,
        at,
        history ? at : null,
        repair,
        findingId,
        id,
        sha,
      ],
    );
    const path = "/api/operator/benchmarks/" + id;
    const req = new Request("http://localhost" + path, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ results: [{ findingId, result: "unchecked" }] }),
    });
    const raw = `https://raw.githubusercontent.com/${repository}/${sha}/recordings/lux/${repair}`;
    const body =
      "```patch-review\n" +
      JSON.stringify({
        commit: sha,
        before: raw + "/before.mp4",
        after: raw + "/after.mp4",
      }) +
      "\n```";
    let marked = false,
      merged = history,
      closed = history,
      updated = at,
      gets = 0;
    if (phase === "merged timeline backoff") {
      await refreshOutcomes(
        pool,
        Date.now() + 5000,
        async () => new Response(null, { status: 502 }),
      );
      const retry = async () =>
        (
          await pool.query(
            "SELECT due_at::text,history_due FROM lux_outcome_pulls WHERE attempts=1",
          )
        ).rows[0];
      const before = await retry();
      assert.equal(before.history_due, true);
      await withWorkspaceRequest(req, owner, undefined, () =>
        benchmarksAPI(req, store, path),
      );
      marked = true;
      assert.deepEqual(await retry(), { ...before, history_due: false });
      await pool.query("UPDATE lux_outcome_pulls SET due_at=now()");
    }
    const tick = () =>
      refreshOutcomes(pool, Date.now() + 5000, async (url) => {
        const timeline = String(url).includes("/timeline");
        if (!marked) {
          assert.equal(timeline, history);
          await withWorkspaceRequest(req, owner, undefined, () =>
            benchmarksAPI(req, store, path),
          );
          marked = true;
        }
        if (timeline) return Response.json([]);
        gets++;
        return Response.json({
          number: 1,
          id: 1,
          title: "Calendar",
          user: { login: "casey" },
          body,
          head: { sha },
          base: { repo: { full_name: repository, private: false } },
          state: closed ? "closed" : "open",
          created_at: at,
          updated_at: updated,
          closed_at: closed ? updated : null,
          merged_at: merged ? updated : null,
          merge_commit_sha: merged ? sha : null,
        });
      });
    await tick();
    assert.ok(marked);
    const read = async () => (await readBenchmarks(store)).results;
    if (!(await read())[0]?.pull)
      assert.ok(
        (await pool.query(outcomeDueSql())).rowCount,
        "unlinked publication needs a wake",
      );
    await tick();
    await tick();
    const results = await read();
    assert.equal(results.length, 1);
    assert.equal(results[0]?.pull?.state, history ? "merged" : "open");
    assert.equal(gets, history ? 1 : 2);
    if (!history) {
      for (const state of ["closed", "open"]) {
        closed = state === "closed";
        updated = closed ? "2026-01-02T00:00:00Z" : "2026-01-03T00:00:00Z";
        await notifyPull(store, {
          repository: { full_name: repository, private: false },
          pull_request: { id: 1, number: 1, updated_at: updated },
        });
        await tick();
        assert.equal((await read())[0]?.pull?.state, state);
      }
      merged = closed = true;
      updated = "2026-01-04T00:00:00Z";
      await pool.query(
        "UPDATE lux_outcome_pulls SET checked_at=now()-interval '5 minutes'",
      );
      await tick();
      assert.equal((await read())[0]?.pull?.state, "merged");
      assert.equal((await read())[0]?.decision, "merge");
    }
  });
