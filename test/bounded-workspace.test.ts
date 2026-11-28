import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { Pool } from "pg";
import { migrate } from "../scripts/migrate.ts";
import { PostgresStore } from "../src/postgres.ts";
import { hostedAPI, csrf } from "../src/hosted-api.ts";

test(
  "workspace bootstrap stays bounded and old records remain searchable",
  { skip: !process.env.LUX_TEST_DATABASE_URL },
  async () => {
    const url = new URL(process.env.LUX_TEST_DATABASE_URL!);
    assert.match(url.pathname, /^\/lux_test_/);
    const admin = new Pool({ connectionString: url.toString() });
    const schema = `bounded_${randomUUID().replaceAll("-", "")}`;
    await admin.query(`CREATE SCHEMA ${schema}`);
    url.searchParams.set("options", `-c search_path=${schema}`);
    const pool = new Pool({ connectionString: url.toString() }),
      store = new PostgresStore("clerk:bounded", pool);
    Object.assign(process.env, {
      APP_ORIGIN: "https://lux.test",
      LUX_CSRF_SECRET: "bounded-workspace",
      LUX_TEST_TRANSPORT: "1",
    });
    const read = (path: string, body?: unknown) =>
      hostedAPI(
        new Request("https://lux.test/api" + path, {
          method: body === undefined ? "GET" : "POST",
          headers: {
            origin: "https://lux.test",
            "content-type": "application/json",
            "x-lux-csrf": csrf(store.owner),
          },
          body: body === undefined ? undefined : JSON.stringify(body),
        }),
        store.owner,
        undefined,
        store,
      );
    try {
      await migrate(pool);
      const project = randomUUID(),
        oldestAgent = randomUUID();
      await pool.query(
        "INSERT INTO lux_records(owner,kind,id,data) VALUES($1,'project',$2,$3)",
        [
          store.owner,
          project,
          JSON.stringify({
            id: project,
            name: "Old project",
            origin: "https://old.example.test",
          }),
        ],
      );
      await pool.query(
        "INSERT INTO lux_records(owner,kind,id,data) VALUES($1,'agent',$2,$3)",
        [
          store.owner,
          oldestAgent,
          JSON.stringify({
            id: oldestAgent,
            projectId: project,
            name: "Oldest address agent",
            task: "Keep this full assignment",
            mode: "vanilla",
          }),
        ],
      );
      await pool.query(
        `INSERT INTO lux_records(owner,kind,id,data) SELECT $1,'agent',id,jsonb_build_object('id',id,'projectId',$2::text,'name','Recent agent','task',repeat('x',10000),'mode','vanilla') FROM (SELECT gen_random_uuid() id FROM generate_series(1,250)) x`,
        [store.owner, project],
      );
      await pool.query(
        `INSERT INTO lux_records(owner,kind,id,data) SELECT $1,'run',id,jsonb_build_object('id',id,'agentId',$2::text,'state','completed','createdAt',now(),'actions',0,'snapshot',jsonb_build_object('project',jsonb_build_object('id',$3::text),'agent',jsonb_build_object('name','Old history')),'privatePayload',repeat('x',1000)) FROM (SELECT gen_random_uuid() id FROM generate_series(1,10000)) x`,
        [store.owner, oldestAgent, project],
      );
      await pool.query(
        `INSERT INTO lux_records(owner,kind,id,data) SELECT $1,'finding',id,jsonb_build_object('id',id,'runId',$2::text,'projectId',$3::text,'title','Saved report','status','suspected','createdAt',now(),'surface','https://old.example.test') FROM (SELECT gen_random_uuid() id FROM generate_series(1,10000)) x`,
        [store.owner, randomUUID(), project],
      );
      const started = performance.now(),
        response = await read("/state"),
        text = await response.text();
      assert.equal(response.status, 200);
      const state = JSON.parse(text),
        bytes = Buffer.byteLength(text),
        elapsedMs = performance.now() - started;
      assert(bytes < 2 * 1024 * 1024, `Bootstrap returned ${bytes} bytes`);
      assert.equal(state.bounded, true);
      for (const key of ["projects", "agents", "runs", "findings"])
        assert(state[key].length <= 100, key);
      assert(state.history.agent);
      assert(state.history.run);
      assert(state.history.finding);
      const old = await (
        await read("/history/search", {
          kind: "agent",
          search: "Oldest address",
        })
      ).json();
      assert.equal(old.items.length, 1);
      assert.equal(old.items[0].id, oldestAgent);
      assert.equal(
        (await (await read(`/agents/${oldestAgent}`)).json()).task,
        "Keep this full assignment",
      );
      const historicalRuns = await (
        await read("/history/search", {
          kind: "run",
          agentId: oldestAgent,
          pageSize: 10,
        })
      ).json();
      assert.equal(historicalRuns.items.length, 10);
      assert(historicalRuns.nextCursor);
      const unchanged = await (
        await read(`/state?revision=${encodeURIComponent(state.revision)}`)
      ).json();
      assert.equal(unchanged.unchanged, true);
      const listed = await (await read("/agents")).json();
      assert(listed.length <= 100);
      await mkdir("test-results/readiness-f03-consumers", { recursive: true });
      await writeFile(
        "test-results/readiness-f03-consumers/api.json",
        JSON.stringify(
          {
            passed: true,
            runs: 10000,
            findings: 10000,
            agents: 251,
            bootstrapBytes: bytes,
            localHandlerMs: elapsedMs,
            budgetBytes: 2097152,
            oldAgentSearchable: true,
            oldRunHistoryReachable: true,
            revisionPolling: true,
          },
          null,
          2,
        ),
      );
    } finally {
      await pool.end();
      await admin.query(`DROP SCHEMA ${schema} CASCADE`);
      await admin.end();
    }
  },
);
