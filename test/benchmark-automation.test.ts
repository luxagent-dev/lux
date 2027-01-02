// Failures: a finished public run of the chosen workspace never reaches
// Benchmarks without a browser; another workspace, a private repository or an
// unconfirmed one gets in; a run that found nothing or stopped early is left
// out; an unreviewed finding counts as a failure; a removed run comes back; a
// person's review changes; later checks leave a saved cost too low; an older
// reading of a cost replaces a newer one; a continued run whose new work has no
// price keeps its old cost; a check that settles during a save is never
// counted; a tick out of time still claims runs it can't add.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { addFinishedRuns } from "../src/benchmark-automation.ts";
import { benchmarkTotals } from "../src/benchmark-inputs.ts";
import { benchmarksAPI, readBenchmarks } from "../src/benchmarks.ts";
import { dispatch, nextDispatchDue } from "../src/dispatch.ts";
import type { WorkerHost } from "../src/worker-host.ts";
import { withWorkspaceRequest } from "../src/workspace-request.ts";
import { database, PostgresStore } from "../src/postgres.ts";
import { pageFixture, person } from "./page-fixture.ts";

const host: WorkerHost = {
  list: async () => [],
  get: async () => null,
  create: async () => assert.fail("Benchmarks cannot start a worker"),
  destroy: async () => {},
};

test("the chosen workspace", async (t) => {
  const f = await pageFixture();
  const pool = database();
  t.after(f.close);
  for (const kind of ["personal", "company"] as const)
    await t.test(
      `finished public runs of a chosen ${kind} workspace become benchmarks`,
      { timeout: 60000 },
      async (t) => {
        await pool.query(`DELETE FROM lux_records; DELETE FROM lux_benchmark_runs; DELETE FROM lux_operators;
        DELETE FROM lux_sessions; UPDATE lux_outcome_budget SET requests=0,resume_at=now()`);
        const admin = f.boss;
        const owner = kind === "company" ? f.workspace : admin;
        const other = kind === "company" ? admin : f.workspace;
        t.mock.method(console, "log", () => {});
        await pool.query(
          "INSERT INTO lux_operators(owner,role) VALUES($1,'admin')",
          [admin],
        );
        delete process.env.LUX_BENCHMARK_WORKSPACE;
        delete process.env.LUX_OUTCOME_GITHUB_CONNECTION;
        const asked: string[] = [];
        let answer: () => Response;
        const open = () => Response.json({ private: false, language: "Go" });
        answer = open;
        t.mock.method(
          globalThis,
          "fetch",
          async (url: string, init?: RequestInit) => {
            const name =
              /^https:\/\/api\.github\.com\/repos\/([^/]+\/[^/]+)$/.exec(
                String(url),
              )?.[1];
            if (!name) return new Response(null, { status: 503 });
            assert.equal(new Headers(init?.headers).get("authorization"), null);
            asked.push(name);
            return answer();
          },
        );
        const tick = () => dispatch(host);
        // Runs once, right after the next query that matches. It stands in
        // for whatever else happens between two steps of the code under test.
        let between: [RegExp, () => Promise<unknown>] | undefined;
        const query = pool.query.bind(pool) as (
          ...args: unknown[]
        ) => Promise<unknown>;
        t.mock.method(pool, "query", async (...args: unknown[]) => {
          const result = await query(...args);
          if (typeof args[0] === "string" && between?.[0].test(args[0])) {
            const [, then] = between;
            between = undefined;
            await then();
          }
          return result;
        });
        const synced = /ORDER BY m\.synced_at LIMIT 10/;
        let skew = 0;
        const clock = Date.now;
        t.mock.method(Date, "now", () => clock() + skew);
        const at = new Date(Date.now() - 60000).toISOString();
        const save = async (data: object = {}, to = owner, micros = 500) => {
          const sessionId = randomUUID();
          const id = await f.save(
            "run",
            {
              state: "completed",
              createdAt: at,
              completedAt: at,
              execution: "openai_hosted",
              sessionId,
              verifierSessionIds: [],
              model: "gpt-6.2-sol",
              investigation: { repository: "Studio/Calendar" },
              snapshot: { project: {}, agent: {} },
              ...data,
            },
            to,
          );
          await pool.query(
            "INSERT INTO lux_sessions(session_id,run_id,owner,closed) VALUES($1,$2,$3,true)",
            [sessionId, id, to],
          );
          await pool.query(
            `INSERT INTO lux_model_usage(owner,run_id,session_id,turn_id,phase,model,state,input_tokens,output_tokens,estimated_usd_micros)
           VALUES($1,$2,$3,'__session__','explore','gpt-6.2-sol','estimated',1,1,$4)`,
            [to, id, sessionId, micros],
          );
          return id;
        };
        // What a continuation leaves: one more session, priced or not.
        const work = async (id: string, micros: number | null) => {
          const sessionId = randomUUID();
          await pool.query(
            "INSERT INTO lux_sessions(session_id,run_id,owner,closed) VALUES($1,$2,$3,true)",
            [sessionId, id, owner],
          );
          await pool.query(
            `INSERT INTO lux_model_usage(owner,run_id,session_id,turn_id,phase,model,state,input_tokens,output_tokens,estimated_usd_micros)
           VALUES($1,$2,$3,'__session__','explore','gpt-6.2-sol',$4,1,1,$5)`,
            [
              owner,
              id,
              sessionId,
              micros === null ? "unknown" : "estimated",
              micros,
            ],
          );
        };
        const finding = (runId: string, createdAt = at) =>
          f.save("finding", { runId, status: "suspected", createdAt }, owner);
        const marked = async () =>
          (
            await pool.query(
              `SELECT run_id AS id,repository,language,usd_micros::int AS run,check_usd_micros::int AS checks
             FROM lux_benchmark_runs ORDER BY run_id`,
            )
          ).rows;
        const ids = async () => (await marked()).map((row) => row.id);
        const results = async (id: string) =>
          (
            await pool.query(
              "SELECT finding_id AS id,result FROM lux_benchmark_results WHERE run_id=$1 ORDER BY finding_id",
              [id],
            )
          ).rows;
        const change = (
          id: string,
          method: string,
          results: object[] = [],
          shown?: string[],
        ) => {
          const path = `/api/operator/benchmarks/${id}`;
          const request = new Request(`https://lux.test${path}`, {
            method,
            headers: { "content-type": "application/json" },
            ...(method === "PUT"
              ? { body: JSON.stringify({ results, shown }) }
              : {}),
          });
          return withWorkspaceRequest(request, admin, undefined, () =>
            benchmarksAPI(request, new PostgresStore(admin, pool), path),
          );
        };
        const due = async () => (await nextDispatchDue(null)) ?? Infinity;
        try {
          const found = await save();
          const findingId = await finding(found);
          const clean = await save();
          // Lux doesn't know the final cost of a run that ended blocked.
          const blocked = await save({ state: "blocked" });
          const ended = [
            await save({ state: "failed" }),
            await save({ state: "stopped" }),
            blocked,
          ];
          const secret = { repository: "studio/secret" };
          const left = [
            await save({}, other),
            await save({}, person()),
            await save({
              state: "running",
              completedAt: undefined,
              execution: "local_worker",
            }),
            await save({ state: "blocked", completedAt: undefined }),
            await save({ investigation: { ...secret, private: true } }),
            await save({
              investigation: secret,
              snapshot: { project: { privateRepository: {} }, agent: {} },
            }),
            await save({ repair: { findingId } }),
          ];

          // Nothing is chosen, so nothing happens.
          await tick();
          assert.deepEqual([await ids(), asked], [[], []]);

          // GitHub doesn't confirm a public repository.
          process.env.LUX_BENCHMARK_WORKSPACE = owner;
          assert((await due()) <= Date.now(), "waiting runs wake the cron");
          const retry = () =>
            pool.query(
              "UPDATE lux_benchmark_skips SET retry_at=now() WHERE retry_at<>'infinity'",
            );
          for (const response of [
            () => new Response(null, { status: 404 }),
            () => new Response(null, { status: 502 }),
            () => Response.json({ private: true }),
            () => Response.json({}),
          ]) {
            answer = response;
            const before = asked.length;
            await tick();
            await tick();
            assert.deepEqual(await ids(), []);
            assert.equal(asked.length, before + 1, "a retry waits");
            await retry();
          }
          answer = open;
          await tick();
          const added = [found, clean, ...ended].toSorted();
          assert.deepEqual(
            await marked(),
            added.map((id) => ({
              id,
              repository: "studio/calendar",
              language: "Go",
              run: id === blocked ? null : 500,
              checks: 0,
            })),
          );
          assert(asked.every((name) => name === "studio/calendar"));
          assert.deepEqual(await results(found), [
            { id: findingId, result: "unchecked" },
          ]);
          assert.deepEqual(await results(clean), []);
          const totals = benchmarkTotals(
            await readBenchmarks(new PostgresStore(admin, pool)),
          );
          assert.equal(totals.runs, 5);
          assert.deepEqual(
            [totals.confirmed, totals.falsePositives, totals.reviewed],
            [0, 0, 0],
          );

          // Later ticks ask GitHub nothing and add nothing.
          const before = asked.length;
          await tick();
          assert.equal(asked.length, before);
          assert.deepEqual(await ids(), added);
          assert((await due()) > Date.now() + 1000);

          // A later check counts toward the saved cost.
          await save({ nativeCheck: { findingId } }, owner, 30);
          await tick();
          const row = (await marked()).find(({ id }) => id === found);
          assert.deepEqual([row.run, row.checks], [500, 30]);

          // A review stays, and so does a finding someone left out. A finding
          // from a continuation joins the run unreviewed.
          const omitted = await finding(found);
          await change(found, "PUT", [{ findingId, result: "confirmed" }]);
          const next = await finding(
            found,
            new Date(Date.now() + 1000).toISOString(),
          );
          await tick();
          const reviewed = await results(found);
          assert.deepEqual(
            reviewed,
            [
              { id: findingId, result: "confirmed" },
              { id: next, result: "unchecked" },
            ].toSorted((a, b) => (a.id < b.id ? -1 : 1)),
          );
          assert(!reviewed.some(({ id }) => id === omitted));

          // A save from an editor opened before the continuation never showed
          // its finding, so it can't leave it out. A later one can.
          const known = [{ findingId, result: "confirmed" }];
          await change(found, "PUT", known, [findingId, omitted]);
          assert.deepEqual(await results(found), reviewed);
          await change(found, "PUT", known, [findingId, omitted, next]);
          assert.deepEqual(await results(found), [
            { id: findingId, result: "confirmed" },
          ]);
          // The continuation's finding is dated ahead, which alone would
          // bring it back. From here on it is older than the last sync.
          await pool.query(
            "UPDATE lux_records SET data=jsonb_set(data,'{createdAt}',to_jsonb($2::text)) WHERE id=$1",
            [next, at],
          );
          // What someone left out stays out, also for an older editor.
          await change(found, "PUT", known, [findingId, omitted]);
          assert.equal((await results(found)).length, 1);

          // A finding can also join while the save waits for GitHub.
          let joined = "";
          between = [
            /data->'nativeCheck'->>'findingId'=ANY/,
            async () => {
              joined = await finding(found);
              await pool.query(
                `WITH m AS (UPDATE lux_benchmark_runs SET synced_at=clock_timestamp() WHERE run_id=$1)
                 INSERT INTO lux_benchmark_results(run_id,finding_id,result) VALUES($1,$2,'unchecked')`,
                [found, joined],
              );
            },
          ];
          await change(found, "PUT", known, [findingId, omitted, next]);
          assert.deepEqual(
            (await results(found)).map((row) => row.id).toSorted(),
            [findingId, joined].toSorted(),
          );
          await change(found, "PUT", known, [findingId, omitted, next, joined]);

          // A removed run stays out until someone marks it again.
          await change(clean, "DELETE");
          const late = await save();
          await change(late, "DELETE");
          await tick();
          await tick();
          assert(![clean, late].some((id) => left.includes(id)));
          assert.deepEqual(
            await ids(),
            added.filter((id) => id !== clean),
          );
          // A first save keeps a finding its editor never showed, too.
          const [seen, unseen] = [await finding(late), await finding(late)];
          await change(
            late,
            "PUT",
            [{ findingId: seen, result: "confirmed" }],
            [seen],
          );
          assert.deepEqual(
            await results(late),
            [
              { id: seen, result: "confirmed" },
              { id: unseen, result: "unchecked" },
            ].toSorted((a, b) => (a.id < b.id ? -1 : 1)),
          );
          await change(late, "DELETE");
          await change(clean, "PUT");
          assert.deepEqual(await ids(), added);

          // A cost read before someone's newer save must not replace it.
          const [failed, stopped] = ended as [string, string];
          const cost = async (id: string) => {
            const row = (await marked()).find((row) => row.id === id);
            return [row.run, row.checks];
          };
          await work(failed, 100);
          between = [
            synced,
            () =>
              pool.query(
                "UPDATE lux_benchmark_runs SET usd_micros=900,synced_at=clock_timestamp() WHERE run_id=$1",
                [failed],
              ),
          ];
          await tick();
          assert.equal(between, undefined);
          assert.deepEqual(await cost(failed), [900, 0]);

          // A continuation nobody can price makes the whole run's cost unknown.
          await work(stopped, null);
          await tick();
          assert.deepEqual(await cost(stopped), [null, 0]);

          // A check that settles while a save waits still counts afterwards.
          const [, checks] = await cost(found);
          between = [
            /data->'nativeCheck'->>'findingId'=ANY/,
            () => save({ nativeCheck: { findingId } }, owner, 7),
          ];
          await change(found, "PUT", [{ findingId, result: "confirmed" }]);
          assert.equal(between, undefined);
          assert.deepEqual(await cost(found), [500, checks]);
          await tick();
          assert.deepEqual(await cost(found), [500, checks + 7]);

          // Old usage Lux can no longer price adds no work, so the saved cost stays.
          await pool.query(
            "UPDATE lux_model_usage SET state='unknown',estimated_usd_micros=NULL,updated_at=$2 WHERE run_id=$1",
            [found, at],
          );
          await save({ nativeCheck: { findingId } }, owner, 3);
          await tick();
          assert.deepEqual(await cost(found), [500, checks + 10]);

          // The repository turns private: saved runs stay, new ones wait.
          answer = () => new Response(null, { status: 404 });
          await save();
          await tick();
          assert.deepEqual(await ids(), added);

          // A tick that runs out of time before the check claims nothing, so
          // the waiting run isn't pushed back for a request that can't finish.
          await retry();
          const waiting = async () =>
            (
              await pool.query(
                `SELECT (SELECT requests FROM lux_outcome_budget) AS requests,
                   (SELECT sum(attempts)::int FROM lux_benchmark_skips WHERE retry_at<>'infinity') AS attempts`,
              )
            ).rows[0];
          const untouched = [await waiting(), asked.length];
          between = [synced, async () => (skew = 10000)];
          await addFinishedRuns(pool, Date.now() + 5000);
          skew = 0;
          assert.equal(between, undefined);
          assert.deepEqual([await waiting(), asked.length], untouched);

          // The hourly GitHub limit holds work back instead of dropping it.
          await retry();
          await pool.query(
            "UPDATE lux_outcome_budget SET requests=48,window_start=now()",
          );
          const spent = asked.length;
          await tick();
          assert.equal(asked.length, spent);
          assert((await due()) > Date.now() + 3000000);

          // A connection's pause leaves these checks alone. GitHub's own
          // limit stops them for an hour, and the run still joins later.
          process.env.LUX_OUTCOME_GITHUB_CONNECTION = `${admin}/12`;
          const reset = () =>
            pool.query(
              "UPDATE lux_outcome_budget SET requests=0,resume_at=now()+interval '1 hour'",
            );
          await reset();
          answer = () => new Response(null, { status: 429 });
          await tick();
          assert.equal(asked.length, spent + 1);
          await retry();
          await tick();
          assert.equal(asked.length, spent + 1);
          assert((await due()) > Date.now() + 3000000);
          await reset();
          answer = open;
          await tick();
          assert.equal((await ids()).length, added.length + 1);
        } finally {
          delete process.env.LUX_BENCHMARK_WORKSPACE;
          delete process.env.LUX_OUTCOME_GITHUB_CONNECTION;
        }
      },
    );
});
