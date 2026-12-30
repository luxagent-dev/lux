// Failures: choosing the bugs to check automatically reads the account's runs
// again for each waiting bug; a bug that already had a check, of either kind,
// is chosen again; a check in another account counts; an archived agent, an
// unfinished source run, a spent budget or a bug from before the setting was
// turned on is chosen; bugs come out of order.
import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { performanceDatabase } from "./performance-database.ts";
import { database, PostgresStore } from "../src/postgres.ts";
import { enqueueAutomaticVerification } from "../src/verification-dispatch.ts";

test(
  "automatic checks find each waiting bug without reading every run",
  { timeout: 120000 },
  async () => {
    const db = await performanceDatabase();
    process.env.DATABASE_URL = db.url;
    const pool = database();
    const owner = `clerk:user_${randomUUID()}`;
    const store = new PostgresStore(owner, pool);
    const save = async (
      kind: string,
      data: Record<string, unknown> = {},
      recordOwner = owner,
    ) => {
      const id = randomUUID();
      await pool.query(
        "INSERT INTO lux_records(owner,kind,id,data) VALUES($1,$2,$3,$4)",
        [recordOwner, kind, id, { id, ...data }],
      );
      return id;
    };
    const project = (data: Record<string, unknown> = {}) =>
      save("project", {
        verificationSettings: { enabled: true },
        verificationEnabledAt: "2026-02-01",
        ...data,
      });
    const bug = async (
      projectId: string,
      agentId: string,
      { run = {}, finding = {} } = {},
    ) => {
      const runId = await save("run", { agentId, state: "completed", ...run });
      return save("finding", {
        runId,
        projectId,
        createdAt: "2026-03-01",
        status: "confirmed",
        impact: "People cannot pay.",
        suggestedFix: "Add the tax.",
        evidenceIds: ["one"],
        ...finding,
      });
    };
    // The bugs that the check would start on, and the statement that chose them.
    const chosen = async () => {
      let ids: string[] = [],
        statement: [string, unknown[] | undefined] | undefined;
      const query = store.query.bind(store);
      store.query = async (...args: Parameters<typeof query>) => {
        const result = await query(...args);
        if (!args[0].includes("verificationAutoAttemptedAt")) return result;
        statement = args as [string, unknown[] | undefined];
        ids = result.rows.map((row) => row.data.id);
        return { ...result, rows: [], rowCount: 0 };
      };
      try {
        await enqueueAutomaticVerification(store);
      } finally {
        store.query = query;
      }
      assert(statement);
      return { ids, statement };
    };
    try {
      const shop = await project(),
        agent = await save("agent"),
        archived = await save("agent", { archivedAt: "2026-02-02" }),
        off = await project({ verificationSettings: { enabled: false } }),
        spent = await project({ verificationReservedCents: 100 });
      const first = await bug(shop, agent);
      const native = await bug(shop, agent),
        replay = await bug(shop, agent),
        second = await bug(shop, agent);
      await save("run", {
        state: "completed",
        nativeCheck: { findingId: native },
      });
      await save("run", { state: "failed", fixCheck: { findingId: replay } });
      await save(
        "run",
        { state: "completed", fixCheck: { findingId: second } },
        `clerk:user_${randomUUID()}`,
      );
      await bug(shop, archived);
      await bug(off, agent);
      await bug(spent, agent);
      await bug(shop, agent, { run: { state: "failed" } });
      await bug(shop, agent, { run: { repair: {} } });
      await bug(shop, agent, { finding: { createdAt: "2026-01-01" } });
      await bug(shop, agent, { finding: { duplicateOf: first } });
      await bug(shop, agent, { finding: { queueState: "invalid" } });
      await bug(shop, agent, {
        finding: { verificationAutoAttemptedAt: "2026-03-02" },
      });
      assert.deepEqual((await chosen()).ids, [first, second]);

      // Runs as large as real ones, which Postgres stores out of line.
      await pool.query(
        `INSERT INTO lux_records(owner,kind,id,data)
         SELECT $1,'run',id,jsonb_build_object('id',id,'agentId',$2::text,'state','completed','report',$3::text)
         FROM (SELECT gen_random_uuid() id FROM generate_series(1,1500)) runs`,
        [owner, agent, randomBytes(6000).toString("base64")],
      );
      await pool.query(
        `INSERT INTO lux_records(owner,kind,id,data)
         SELECT $1,'agent',id,jsonb_build_object('id',id) FROM (SELECT gen_random_uuid() id FROM generate_series(1,300)) agents`,
        [owner],
      );
      const blocks = async (count: number) => {
        for (let index = 0; index < count; index++) await bug(shop, agent);
        await pool.query("ANALYZE lux_records");
        const { statement } = await chosen();
        const { rows } = await pool.query(
          "EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) " + statement[0],
          statement[1],
        );
        const plan = rows[0]["QUERY PLAN"][0].Plan;
        return plan["Shared Hit Blocks"] + plan["Shared Read Blocks"];
      };
      const few = await blocks(1),
        many = await blocks(40);
      assert(
        many < 43 * 40,
        `3 waiting bugs read ${few} blocks; 43 read ${many}`,
      );
    } finally {
      await pool.end();
      await db.close();
    }
  },
);
