// Failures: the account's model total carries each run's whole cost record
// through its joins, so Postgres writes them to a temporary file; a run loses
// its markup, or a run without its own markup loses the prepaid one; a session
// of a run that Lux no longer knows is left out; runs before a start date
// count; a session without a price isn't reported.
import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { performanceDatabase } from "./performance-database.ts";
import { database, PostgresStore } from "../src/postgres.ts";
import { accountModelEstimate } from "../src/costs.ts";

test(
  "an account's model total reads only each run's markup",
  { timeout: 120000 },
  async () => {
    const db = await performanceDatabase();
    process.env.DATABASE_URL = db.url;
    const pool = database();
    const store = new PostgresStore(`clerk:user_${randomUUID()}`, pool);
    const usage = (
      runId: string,
      micros: number | null,
      state = "estimated",
      turn = "__session__",
    ) =>
      pool.query(
        `INSERT INTO lux_model_usage(owner,run_id,session_id,turn_id,phase,model,state,estimated_usd_micros)
         VALUES($1,$2::uuid,$2::text,$3,'explore','gpt-6-luna',$4,$5)`,
        [store.owner, runId, turn, state, micros],
      );
    const facts = (createdAt: string, markupPercent?: number) => ({
      createdAt,
      ...(markupPercent === undefined ? {} : { billing: { markupPercent } }),
      snapshot: { project: { id: "shop", name: "Shop" } },
    });
    const erased = async (data: object) => {
      const id = randomUUID();
      await pool.query(
        "INSERT INTO lux_run_attribution(owner,run_id,project_id,project_name,facts) VALUES($1,$2,'shop','Shop',$3)",
        [store.owner, id, data],
      );
      return id;
    };
    try {
      await pool.query(
        `WITH runs AS (INSERT INTO lux_run_attribution(owner,run_id,project_id,project_name,facts)
           SELECT $1,gen_random_uuid(),'shop','Shop',$2::jsonb||jsonb_build_object('name',repeat(md5(i::text),12))
           FROM generate_series(1,6000) i RETURNING run_id)
         INSERT INTO lux_model_usage(owner,run_id,session_id,turn_id,phase,model,state,estimated_usd_micros)
         SELECT $1,run_id,run_id::text,'__session__','explore','gpt-6-luna','estimated',10 FROM runs`,
        [store.owner, facts("2026-11-01T00:00:00.000Z", 20)],
      );
      // 6,000 runs of 10 with 20% added.
      let total = 72000;
      const check = async (added: number, since: Date | null = null) => {
        const { rows } = await accountModelEstimate(store, since);
        assert.equal(Number(rows[0]!.micros), added, JSON.stringify(rows));
        return rows[0]!;
      };
      await check(total);
      await usage(await erased(facts("2026-12-02T00:00:00.000Z", 50)), 101);
      await check((total += 152));
      // A saved run without separate cost facts.
      const live = randomUUID();
      await pool.query(
        "INSERT INTO lux_records(owner,kind,id,data) VALUES($1,'run',$2,$3)",
        [store.owner, live, facts("2026-12-03T00:00:00.000Z", 10)],
      );
      await usage(live, 100);
      await check((total += 110));
      const prepaid = await erased(facts("2026-12-04T00:00:00.000Z"));
      await usage(prepaid, 100);
      await check((total += 100));
      await pool.query("INSERT INTO lux_prepaid_accounts(owner) VALUES($1)", [
        store.owner,
      ]);
      await pool.query(
        "INSERT INTO lux_prepaid_reservations(owner,run_id,reserved_usd_micros) VALUES($1,$2,1000)",
        [store.owner, prepaid],
      );
      await check((total += 30));
      await usage(randomUUID(), 7);
      await check((total += 7));
      const unpriced = await erased(facts("2026-12-05T00:00:00.000Z"));
      await usage(unpriced, null, "unknown", "turn");
      const row = await check(total);
      assert.equal(row.unknown_sessions, 1);
      // Runs since December, without the session of the unknown run.
      await check(152 + 110 + 130, new Date("2026-12-01T00:00:00Z"));

      await pool.query("ANALYZE");
      let plan = "";
      let temporary = 0;
      await accountModelEstimate({
        owner: store.owner,
        query: async (sql: string, values?: unknown[]) => {
          const client = await pool.connect();
          try {
            await client.query("BEGIN; SET LOCAL work_mem='2MB'");
            const { rows } = await client.query(
              "EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) " + sql,
              values,
            );
            plan = JSON.stringify(rows[0]["QUERY PLAN"][0].Plan);
            temporary = rows[0]["QUERY PLAN"][0].Plan["Temp Written Blocks"];
            return { rows: [] };
          } finally {
            await client.query("ROLLBACK");
            client.release();
          }
        },
      } as never);
      assert(plan);
      assert.equal(temporary, 0, `It wrote ${temporary} blocks to a file`);
    } finally {
      await pool.end();
      await db.close();
    }
  },
);
