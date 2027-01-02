// Failures: a finished public run of the chosen workspace never reaches
// Benchmarks without a browser; another workspace, a private repository or an
// unconfirmed one gets in; a run that found nothing or stopped early is left
// out; an unreviewed finding counts as a failure; a removed run comes back; a
// person's review changes; later checks leave a saved cost too low.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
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
        const change = (id: string, method: string, results: object[] = []) => {
          const path = `/api/operator/benchmarks/${id}`;
          const request = new Request(`https://lux.test${path}`, {
            method,
            headers: { "content-type": "application/json" },
            ...(method === "PUT" ? { body: JSON.stringify({ results }) } : {}),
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
          await change(clean, "PUT");
          assert.deepEqual(await ids(), added);

          // The repository turns private: saved runs stay, new ones wait.
          answer = () => new Response(null, { status: 404 });
          await save();
          await tick();
          assert.deepEqual(await ids(), added);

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
