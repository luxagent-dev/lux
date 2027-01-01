import assert from "node:assert/strict";
import { test } from "node:test";
import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import {
  benchmarkTotals,
  matchesBenchmark,
  type Benchmarks,
} from "../src/benchmark-inputs.ts";
import { benchmarksAPI, readBenchmarks } from "../src/benchmarks.ts";
import { applyDatabaseMigrations } from "../src/database-migrations.ts";
import { PostgresStore } from "../src/postgres.ts";
import { withWorkspaceRequest } from "../src/workspace-request.ts";
const repository = "studio/calendar";
const run = {
  id: randomUUID(),
  repository,
  usdMicros: 1000000,
  checkUsdMicros: 200000,
  model: null,
  effort: null,
  startedAt: null,
  language: null,
  canOpen: false,
};
const pull = {
  url: "https://github.com/studio/calendar/pull/1",
  repository,
  number: 1,
  title: "Preserve leap day",
  author: "casey",
  openedAt: "2026-01-01T00:00:00Z",
  mergedAt: "2026-01-01T00:01:00Z",
  state: "merged",
  fixModel: null,
  fixEffort: null,
} as const;
test("unknown costs stay unknown, shared runs count once and unverified PRs never enter totals", () => {
  const data: Benchmarks = {
    runs: [run, { ...run, id: "missing", usdMicros: null }],
    results: [
      { id: "1", runId: run.id, decision: "human", result: "confirmed", pull },
      {
        id: "2",
        runId: run.id,
        decision: "human",
        result: "confirmed",
        pull: { ...pull, number: 2, state: "open", mergedAt: null },
      },
      {
        id: "3",
        runId: null,
        decision: "human",
        result: "confirmed",
        pull: { ...pull, number: 3, mergedAt: "2026-01-01T00:03:00Z" },
      },
      {
        id: "4",
        runId: null,
        decision: "unchecked",
        result: "unchecked",
        pull: { ...pull, number: 4 },
      },
      {
        id: "7",
        runId: run.id,
        decision: "unchecked",
        result: "unchecked",
        pull: null,
      },
      {
        id: "5",
        runId: run.id,
        decision: "human",
        result: "false_positive",
        pull: null,
      },
      {
        id: "6",
        runId: "missing",
        decision: "human",
        result: "confirmed",
        pull: { ...pull, number: 6, state: "closed", mergedAt: null },
      },
    ],
  };
  assert.deepEqual(benchmarkTotals(data), {
    runs: 2,
    findings: 5,
    reviewTotal: 6,
    confirmed: 4,
    falsePositives: 1,
    reviewed: 4,
    pulls: 4,
    merged: 2,
    pending: 1,
    closed: 1,
    repositories: 1,
    accepted: 1,
    timed: 2,
    median: 120000,
    pricedRuns: 1,
    covered: 2,
    coveredMerged: 1,
    usdMicros: 1400000,
    matchedMicros: 1200000,
  });
  assert.equal(
    benchmarkTotals({ runs: [{ ...run, checkUsdMicros: null }], results: [] })
      .matchedMicros,
    null,
  );
  assert.equal(
    benchmarkTotals({
      runs: [{ ...run, usdMicros: 0, checkUsdMicros: 0 }],
      results: [],
    }).usdMicros,
    0,
  );
});
test("search combines PR URLs and words with date, author, repository and state", () => {
  const filters = {
    search: pull.url + "/files",
    author: ["casey"],
    repository: [repository],
    status: ["merged"],
    since: "1",
  } as const;
  for (const [search, matched] of [
    [filters.search, true],
    ["leap #1", true],
    ["wrong", false],
  ] as const) {
    const f = {
      ...filters,
      author: ["casey"],
      repository: [repository],
      status: ["merged"],
      search,
    };
    assert.equal(matchesBenchmark(pull, f, Date.parse(pull.openedAt)), matched);
    assert.equal(
      matchesBenchmark(
        pull,
        { ...f, status: ["open"] },
        Date.parse(pull.openedAt),
      ),
      false,
    );
    assert.equal(
      matchesBenchmark(pull, f, Date.parse(pull.openedAt) + 86400001),
      false,
    );
  }
});
const url = process.env.LUX_TEST_DATABASE_URL;
test(
  "operators can review only accessible public investigations and GitHub status changes reach totals",
  { skip: !url },
  async (t) => {
    assert.match(new URL(url!).pathname, /^\/lux_test_[a-z0-9_]+$/);
    const schema = "bm_" + randomUUID().replaceAll("-", "");
    const pool = new Pool({
      connectionString: url,
      options: "-c search_path=" + schema,
    });
    try {
      await pool.query("CREATE SCHEMA " + schema);
      const c = await pool.connect();
      try {
        await applyDatabaseMigrations(
          c,
          new URL("../migrations/", import.meta.url),
        );
      } finally {
        c.release();
      }
      const owner = "clerk:user_benchmark",
        viewer = "clerk:user_observer";
      await pool.query(
        "INSERT INTO lux_operators(owner,role) VALUES($1,'admin'),($2,'viewer')",
        [owner, viewer],
      );
      const id = run.id,
        findingId = randomUUID();
      const record = {
        id,
        state: "completed",
        phase: "explore",
        createdAt: pull.openedAt,
        investigation: { repository },
        snapshot: {
          agent: { mode: "vanilla", maxMinutes: 10, maxCostCents: 50 },
          project: { id: randomUUID() },
        },
      };
      await pool.query(
        "INSERT INTO lux_records(owner,kind,id,data) VALUES($1,'run',$2,$3),($1,'finding',$4,$5)",
        [
          owner,
          id,
          record,
          findingId,
          { id: findingId, runId: id, title: "Omitted private text" },
        ],
      );
      const store = new PostgresStore(owner, pool);
      const path = "/api/operator/benchmarks";
      const call = (
        actor: string,
        method: string,
        results: unknown[] = [],
        token = false,
      ) => {
        const route = path + "/" + id;
        const req = new Request("http://localhost" + route, {
          method,
          headers: { "content-type": "application/json" },
          body: method === "PUT" ? JSON.stringify({ results }) : undefined,
        });
        const execute = () =>
          benchmarksAPI(
            req,
            new PostgresStore(actor, pool),
            route,
            token
              ? { owner: actor, id: "api", scopes: ["observe"] }
              : undefined,
          );
        return actor === owner && !token
          ? withWorkspaceRequest(req, actor, undefined, execute)
          : execute();
      };
      await assert.rejects(
        readBenchmarks(new PostgresStore("clerk:user_other", pool)),
        /Operator access/,
      );
      await assert.rejects(call(viewer, "PUT"), /Viewers/);
      await assert.rejects(call(owner, "PUT", [], true), /run page/);
      await assert.rejects(
        call(owner, "PUT", [{ findingId: randomUUID(), result: "confirmed" }]),
        /belong/,
      );
      await pool.query(
        "UPDATE lux_records SET data=jsonb_set(data,'{investigation,private}','true') WHERE id=$1",
        [id],
      );
      await assert.rejects(call(owner, "GET"), /public repository/);
      await pool.query("UPDATE lux_records SET data=$2 WHERE id=$1", [
        id,
        record,
      ]);
      t.mock.method(globalThis, "fetch", async (url: string) =>
        Response.json({
          id: Number(url.split("/").pop()),
          number: Number(url.split("/").pop()),
          title: pull.title,
          user: { login: pull.author },
          state: "open",
          created_at: pull.openedAt,
          updated_at: pull.openedAt,
          closed_at: null,
          merged_at: null,
          merge_commit_sha: null,
          head: { sha: "a".repeat(40) },
          base: {
            repo: { full_name: repository, private: false, language: "Go" },
          },
        }),
      );
      const automatic = [{ findingId, result: "unchecked", pull: pull.url }];
      await call(owner, "PUT", automatic);
      const decision = async () =>
        (await readBenchmarks(store)).results[0]?.decision;
      assert.equal(await decision(), "pending");
      await pool.query("UPDATE lux_outcome_pulls SET state='closed'");
      assert.equal(await decision(), "needs_review");
      await pool.query("UPDATE lux_outcome_pulls SET state='open'");
      assert.equal(await decision(), "pending");
      await pool.query(
        "UPDATE lux_outcome_pulls SET state='merged',merged_at=$1,attempts=1",
        [pull.mergedAt],
      );
      assert.equal(await decision(), "unchecked");
      await pool.query(
        "UPDATE lux_outcome_pulls SET attempts=0,notified_at=updated_at+interval '1 hour'",
      );
      assert.equal(await decision(), "unchecked");
      await pool.query("UPDATE lux_outcome_pulls SET updated_at=notified_at");
      for (let retry = 0; retry < 2; retry++) {
        const snapshot = await readBenchmarks(store);
        assert.equal(snapshot.results[0]?.decision, "merge");
        assert.equal(snapshot.results[0]?.result, "unchecked");
        const totals = benchmarkTotals(snapshot);
        assert.equal(totals.confirmed, 1);
        assert.equal(totals.merged, 1);
        assert.equal(totals.reviewed, 0);
      }
      await pool.query(
        "UPDATE lux_outcome_pulls SET current_repository='elsewhere/calendar'",
      );
      assert.equal(await decision(), "unchecked");
      await pool.query("UPDATE lux_outcome_pulls SET current_repository=NULL");
      await call(owner, "PUT", [{ findingId, result: "false_positive" }]);
      assert.equal(await decision(), "human");
      assert.equal(benchmarkTotals(await readBenchmarks(store)).confirmed, 0);
      await pool.query(
        "UPDATE lux_outcome_pulls SET state='open',merged_at=NULL",
      );
      const items = [{ findingId, result: "confirmed", pull: pull.url }];
      await call(owner, "PUT", items);
      // Saving a previously automatic link must survive publication retention.
      const repair = randomUUID();
      await pool.query(
        "INSERT INTO lux_records(owner,kind,id,data) VALUES($1,'run',$2,$3)",
        [owner, repair, { id: repair, repair: { findingId } }],
      );
      await pool.query(
        `WITH tracked AS (
        INSERT INTO lux_outcome_pulls(owner,repository,number,context,discovery,fix,state)
        VALUES($1,$2,1,'unknown','lux','lux','open') RETURNING id
      ), published AS (
        INSERT INTO lux_outcome_publications(owner,pull_id,run_id,finding_id,discovery_run_id,revision,commit_sha)
        SELECT $1,id,$3,$4,$5,1,$6 FROM tracked RETURNING pull_id
      ) UPDATE lux_benchmark_results SET pull_id=published.pull_id FROM published WHERE run_id=$5`,
        [owner, repository, repair, findingId, id, "a".repeat(40)],
      );
      await call(owner, "PUT", items);
      await pool.query("DELETE FROM lux_outcome_publications WHERE run_id=$1", [
        repair,
      ]);
      const retained = (await readBenchmarks(store)).results[0]!;
      assert.equal(retained.result, "confirmed");
      assert.equal(retained.pull?.url, pull.url);
      assert.equal(retained.pull?.title, pull.title);
      assert.equal(retained.pull?.author, pull.author);
      const checkId = randomUUID();
      await pool.query(
        "INSERT INTO lux_records(owner,kind,id,data) VALUES($1,'run',$2,$3)",
        [
          owner,
          checkId,
          {
            ...record,
            id: checkId,
            state: "running",
            nativeCheck: { findingId },
          },
        ],
      );
      await call(owner, "PUT", items);
      const data = await readBenchmarks(new PostgresStore(viewer, pool));
      assert.equal(data.runs.length, 1);
      assert.equal(data.runs[0]?.checkUsdMicros, null);
      assert.equal(data.runs[0]?.language, "Go");
      assert.equal(data.results.length, 1);
      assert.equal(data.results[0]?.pull?.state, "open");
      assert(!JSON.stringify(data).includes("Omitted private text"));
      await pool.query(
        "UPDATE lux_outcome_pulls SET state='merged',merged_at=$1",
        [pull.mergedAt],
      );
      assert.equal(benchmarkTotals(await readBenchmarks(store)).median, 60000);
      assert.equal(await decision(), "human");
      await call(owner, "DELETE");
      assert.equal((await readBenchmarks(store)).runs.length, 0);
      // Two imported fixes for one finding, with the newer attempt still open.
      await pool.query(
        `WITH imported AS (
        INSERT INTO lux_outcome_pulls(owner,repository,number,github_id,context,discovery,fix,external_finding,state,opened_at,updated_at,merged_at)
        SELECT '__public_catalog__',$1,n,n,'unknown','lux','lux',$2,
          CASE WHEN n=2 THEN 'merged' ELSE 'open' END,now(),now(),CASE WHEN n=2 THEN now() END
        FROM generate_series(2,3) n RETURNING id
      ) INSERT INTO lux_benchmark_results(pull_id,result,title,author)
        SELECT id,'unchecked','Fix leap year','casey' FROM imported`,
        [repository, findingId],
      );
      await pool.query(
        "UPDATE lux_outcome_pulls SET repository='studio/old-calendar',current_repository=$1 WHERE number=2",
        [repository],
      );
      assert.equal(
        (await readBenchmarks(store)).results.find((r) => !r.groupedUnder)
          ?.decision,
        "merge",
      );
      await call(owner, "PUT", [
        { findingId, result: "unchecked", pull: repository + "#3" },
      ]);
      await pool.query(
        "UPDATE lux_benchmark_runs SET usd_micros=1000000,check_usd_micros=200000 WHERE run_id=$1",
        [id],
      );
      const priced = await readBenchmarks(store);
      const totals = benchmarkTotals(priced);
      assert.deepEqual(
        [
          totals.confirmed,
          totals.reviewTotal,
          totals.covered,
          totals.coveredMerged,
        ],
        [1, 1, 1, 1],
      );
      assert.equal(priced.results.find((r) => !r.groupedUnder)?.runId, id);
      await pool.query(
        "UPDATE lux_benchmark_results SET run_id=NULL,finding_id=NULL WHERE run_id=$1",
        [id],
      );
      await call(owner, "DELETE");
      await pool.query(
        "UPDATE lux_outcome_pulls SET state='merged',merged_at=now() WHERE number=3",
      );
      const imported = await readBenchmarks(store);
      assert.equal(benchmarkTotals(imported).confirmed, 1);
      assert.equal(imported.results.length, 2);
      assert.equal(benchmarkTotals(imported).merged, 2);
      assert.equal(imported.results[0]?.decision, "merge");
      await call(owner, "PUT", [
        { findingId, result: "confirmed", pull: repository + "#2" },
      ]);
      const attached = await readBenchmarks(store);
      assert.equal(benchmarkTotals(attached).confirmed, 1);
      assert.equal(benchmarkTotals(attached).reviewed, 1);
      assert.equal(benchmarkTotals(attached).merged, 2);
      const manual = attached.results.find((r) => !r.groupedUnder);
      assert.equal(
        attached.results.find((r) => r.pull?.number === 3)?.groupedUnder,
        manual?.id,
      );
      assert.equal(manual?.decision, "human");
      for (let attempt = 0; attempt < 2; attempt++) {
        await call(owner, "PUT", [{ findingId, result: "false_positive" }]);
        const refreshed = await call(owner, "GET");
        assert.deepEqual((await refreshed!.json()).results, [
          { findingId, result: "false_positive", pull: null },
        ]);
        const saved = await readBenchmarks(store);
        const counts = benchmarkTotals(saved);
        assert.deepEqual(
          [counts.confirmed, counts.falsePositives, counts.merged],
          [0, 1, 0],
        );
        assert.equal(
          saved.results.filter((r) => r.pull && r.decision === "overridden")
            .length,
          2,
        );
      }
      await call(owner, "PUT", [
        { findingId, result: "confirmed", pull: repository + "#2" },
      ]);
      await pool.query(
        "UPDATE lux_outcome_pulls SET external_investigation=$1 WHERE number=3",
        [randomUUID()],
      );
      assert.equal(benchmarkTotals(await readBenchmarks(store)).confirmed, 2);
      await pool.query(
        "UPDATE lux_outcome_pulls SET external_investigation=NULL,current_repository='another/calendar' WHERE number=3",
      );
      assert.equal(benchmarkTotals(await readBenchmarks(store)).confirmed, 2);

      await call(owner, "DELETE");
      // A native finding ID is scoped to its run, even in the same project.
      const otherRun = randomUUID();
      await pool.query(
        "INSERT INTO lux_records(owner,kind,id,data) VALUES($1,'run',$2,$3)",
        [viewer, otherRun, { ...record, id: otherRun }],
      );
      await pool.query(
        "INSERT INTO lux_benchmark_runs(run_id,owner,repository) VALUES($1,$2,$5),($3,$4,$5)",
        [id, owner, otherRun, viewer, repository],
      );
      await pool.query(
        "INSERT INTO lux_benchmark_results(run_id,finding_id,result) VALUES($1,$3,'confirmed'),($2,$3,'false_positive')",
        [id, otherRun, findingId],
      );
      const tenants = benchmarkTotals(await readBenchmarks(store));
      assert.equal(tenants.reviewed, 2);
      assert.equal(tenants.falsePositives, 1);
      await pool.query(
        "DELETE FROM lux_benchmark_runs WHERE run_id IN ($1,$2)",
        [id, otherRun],
      );
      const company = "workspace:" + randomUUID();
      await pool.query(
        "INSERT INTO lux_workspaces(owner,name,owner_actor) VALUES($1,'Studio',$2)",
        [company, viewer],
      );
      await pool.query(
        "INSERT INTO lux_workspace_members(id,owner,actor,role) VALUES($1,$2,$3,'viewer')",
        [randomUUID(), company, owner],
      );
      await pool.query("UPDATE lux_records SET owner=$1 WHERE owner=$2", [
        company,
        owner,
      ]);
      await call(owner, "PUT", items);
      assert.equal((await readBenchmarks(store)).runs[0]?.canOpen, true);
      await pool.query(
        "UPDATE lux_workspace_members SET revoked_at=now() WHERE actor=$1",
        [owner],
      );
      await assert.rejects(call(owner, "GET"), /Run not found/);
      assert.equal((await readBenchmarks(store)).runs[0]?.canOpen, false);
      await pool.query("DELETE FROM lux_records WHERE owner=$1", [company]);
      assert.equal((await readBenchmarks(store)).runs[0]?.canOpen, false);
    } finally {
      await pool.query("DROP SCHEMA IF EXISTS " + schema + " CASCADE");
      await pool.end();
    }
  },
);
