import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile, readdir } from "node:fs/promises";
import { Pool } from "pg";
import { capture, manifest } from "../scripts/internal-benchmarks.ts";

const run = randomUUID(),
  project = randomUUID(),
  commit = "a".repeat(40),
  source = randomUUID();
const event = {
  id: randomUUID(),
  source,
  actor: "human",
  code: "ABC-1",
  verdict: "confirmed",
  reason: "reproduced",
};
const marker = {
  internal: true,
  run,
  project,
  commit,
  source,
  versions: {},
  observations: [
    event,
    { id: randomUUID(), source, actor: "human", miss: randomUUID() },
  ],
};
test("markers require explicit consent, unique events and structured references", () => {
  for (const bad of [
    { internal: false },
    { prompt: "secret" },
    { observations: [event, event] },
    { observations: [{ ...event, pull: "https://example.com/?key=secret" }] },
  ])
    assert.throws(() => manifest.parse([{ ...marker, ...bad }]));
});
const url = process.env.LUX_TEST_DATABASE_URL;
test(
  "private benchmark retries, isolation, refresh and deletion",
  { skip: !url },
  async () => {
    assert.match(new URL(url!).pathname, /^\/lux_test_[a-z0-9_]+$/);
    const suffix = randomUUID().replaceAll("-", "");
    const schema = "bench_" + suffix,
      role = "reader_" + suffix;
    const pool = new Pool({
      connectionString: url,
      options: "-c search_path=" + schema,
    });
    let installed = false;
    try {
      await pool.query("CREATE SCHEMA " + schema);
      for (const file of (await readdir("migrations"))
        .filter((f) => f.endsWith(".sql"))
        .sort())
        await pool.query(await readFile("migrations/" + file, "utf8"));
      const setup = await readFile("scripts/internal-benchmarks.sql", "utf8");
      await pool.query(setup);
      installed = true;
      const owner = "synthetic";
      const insert = (kind: string, id: string, data: object) =>
        pool.query(
          "INSERT INTO lux_records(owner,kind,id,data) VALUES($1,$2,$3,$4)",
          [owner, kind, id, { id, ...data }],
        );
      await insert("run", run, {
        snapshot: {
          project: { id: project },
          agent: { mode: "vanilla", maxMinutes: 10, maxCostCents: 50 },
        },
        model: "synthetic",
        investigation: { commit },
        state: "completed",
        prompts: { explore: "secret", verify: "secret" },
        createdAt: new Date().toISOString(),
        completedAt: new Date().toISOString(),
      });
      const finding = randomUUID(),
        evidence = randomUUID();
      await insert("evidence", evidence, { runId: run });
      await insert("finding", finding, {
        runId: run,
        projectId: project,
        title: "secret",
        evidenceIds: [evidence],
      });
      const query = (sql: string) => pool.query(sql).then((r) => r.rows);
      const [{ code }] = await query(
        "SELECT data->>'code' AS code FROM lux_records WHERE kind='finding'",
      );
      const check = randomUUID();
      await insert("run", check, {
        snapshot: { project: { id: project }, agent: { mode: "vanilla" } },
        fixCheck: { sourceRunId: run, findingId: finding },
        state: "completed",
      });
      const native = randomUUID();
      const nativeData = {
        snapshot: { project: { id: project }, agent: { mode: "vanilla" } },
        nativeCheck: { sourceRunId: run, findingId: finding },
        state: "completed",
        investigation: { commit },
      };
      await insert("run", native, nativeData);
      const rows = [
        {
          ...marker,
          checks: [check, native],
          observations: [{ ...event, code }, marker.observations[1]],
        },
      ];
      await assert.rejects(capture(pool, "other", rows, true));
      await assert.rejects(
        capture(pool, owner, [{ ...rows[0], checks: [run] }], true),
      );
      await assert.rejects(
        capture(pool, owner, [{ ...rows[0], checks: [randomUUID()] }], true),
        /Check identity mismatch/,
      );
      await assert.rejects(
        capture(pool, owner, [{ ...marker, run: native, observations: [] }]),
        /Run identity mismatch/,
      );
      for (const invalid of [
        { nativeCheck: { sourceRunId: randomUUID(), findingId: finding } },
        { nativeCheck: { sourceRunId: run, findingId: randomUUID() } },
        { fixCheck: nativeData.nativeCheck },
      ]) {
        const bad = randomUUID();
        await insert("run", bad, { ...nativeData, ...invalid });
        for (const apply of [false, true])
          await assert.rejects(
            capture(pool, owner, [{ ...rows[0], checks: [bad] }], apply),
            /Check identity mismatch/,
          );
      }
      await capture(pool, owner, rows);
      const facts = () => query("SELECT facts FROM lux_benchmarks.runs");
      assert.deepEqual(await facts(), []);
      await capture(pool, owner, rows, true);
      assert.equal((await facts())[0].facts.tokens, null);
      await pool.query(
        `INSERT INTO lux_model_usage(owner,run_id,session_id,turn_id,phase,model,state,input_tokens,output_tokens,estimated_usd_micros)
 SELECT $1,$2,'session',turn,'explore','synthetic','estimated',10,20,100 FROM unnest(array['turn','__session__']) turn`,
        [owner, run],
      );
      await capture(pool, owner, rows, true);
      await capture(pool, owner, rows, true);
      const stored = await facts();
      assert.equal(stored.length, 1);
      assert.deepEqual(
        await query("SELECT training_allowed FROM lux_benchmarks.runs"),
        [{ training_allowed: false }],
      );
      assert.deepEqual(
        (
          await query(
            "SELECT facts->>'finding' as finding FROM lux_benchmarks.checks",
          )
        ).map((row) => row.finding),
        [finding, finding],
      );
      assert.equal(stored[0].facts.tokens.input, 10);
      assert.ok(!JSON.stringify(stored).includes("secret"));
      assert.equal(
        (await query("SELECT * FROM lux_benchmarks.observations")).length,
        2,
      );
      assert.deepEqual(
        (await query("SELECT * FROM lux_benchmarks.findings"))[0].evidence_ids,
        [evidence],
      );
      await assert.rejects(
        capture(
          pool,
          owner,
          [
            {
              ...marker,
              observations: [{ ...event, code, reason: "code_review" }],
            },
          ],
          true,
        ),
        /Conflicting/,
      );
      await pool.query("DELETE FROM lux_records WHERE kind='evidence'");
      assert.deepEqual(
        (await query("SELECT * FROM lux_benchmarks.findings"))[0].evidence_ids,
        [],
      );
      await pool.query("DELETE FROM lux_records WHERE kind='run'");
      assert.deepEqual(await facts(), []);
      assert.deepEqual(
        await query("SELECT * FROM lux_benchmarks.observations"),
        [],
      );
      await pool.query("CREATE ROLE " + role);
      const restricted = new Pool({
        connectionString: url,
        options: "-c role=" + role,
      });
      try {
        await assert.rejects(
          capture(restricted, owner, rows, true),
          /administrator required/,
        );
      } finally {
        await restricted.end();
      }
      const client = await pool.connect();
      try {
        await client.query("SET ROLE " + role);
        for (const sql of [
          "SELECT * FROM lux_benchmarks.runs",
          "DELETE FROM lux_benchmarks.observations",
        ])
          await assert.rejects(client.query(sql), /permission denied/);
      } finally {
        await client.query("RESET ROLE");
        client.release();
      }
    } finally {
      if (installed) await pool.query("DROP SCHEMA lux_benchmarks CASCADE");
      await pool.query("DROP SCHEMA IF EXISTS " + schema + " CASCADE");
      await pool.query("DROP ROLE IF EXISTS " + role);
      await pool.end();
    }
  },
);
