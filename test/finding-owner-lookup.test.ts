// Failures: opening a finding reads other customers' findings; a team member
// loses a finding in a workspace they joined; someone outside the team, or
// removed from it, opens one; a missing finding is not a 404.
import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { performanceDatabase } from "./performance-database.ts";
import { database, PostgresStore } from "../src/postgres.ts";
import { storeForFindingMember } from "../src/finding-queue.ts";

test(
  "opening a finding reads the same amount however many customers there are",
  { timeout: 120000 },
  async () => {
    const db = await performanceDatabase();
    process.env.DATABASE_URL = db.url;
    const pool = database();
    const person = () => {
      const userId = `user_${randomUUID()}`;
      return { userId, owner: `clerk:${userId}` };
    };
    const reporter = person(),
      teammate = person(),
      stranger = person();
    const finding = async (owner: string) => {
      const id = randomUUID();
      await pool.query(
        "INSERT INTO lux_records(owner,kind,id,data) VALUES($1,'finding',$2,$3)",
        [owner, id, { id, createdAt: new Date().toISOString() }],
      );
      return id;
    };
    const open = async (reader: ReturnType<typeof person>, id: string) =>
      (
        await storeForFindingMember(
          new PostgresStore(reader.owner, pool),
          reader.owner,
          reader.userId,
          id,
        )
      ).owner;
    try {
      const id = await finding(reporter.owner);
      await pool.query(
        "INSERT INTO lux_finding_team_members(owner,user_id,email,role) VALUES($1,$2,'teammate@example.test','member')",
        [reporter.owner, teammate.userId],
      );
      const missing = { message: "Finding not found." };
      assert.equal(await open(reporter, id), reporter.owner);
      assert.equal(await open(teammate, id), reporter.owner);
      await assert.rejects(open(stranger, id), missing);
      await assert.rejects(open(reporter, randomUUID()), missing);
      const own = await finding(teammate.owner);
      assert.equal(await open(teammate, own), teammate.owner);
      await assert.rejects(open(reporter, own), missing);

      // Blocks read by the lookup.
      const blocks = async (reader: ReturnType<typeof person>) => {
        await pool.query("VACUUM ANALYZE lux_records");
        const store = new PostgresStore(reader.owner, pool);
        const statements: [string, unknown[] | undefined][] = [];
        const query = store.query.bind(store);
        store.query = async (...args: Parameters<typeof query>) => {
          statements.push(args as [string, unknown[] | undefined]);
          return query(...args);
        };
        await storeForFindingMember(store, reader.owner, reader.userId, id);
        assert.equal(statements.length, 1);
        const [sql, values] = statements[0]!;
        const { rows } = await pool.query(
          "EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) " + sql,
          values,
        );
        const plan = rows[0]["QUERY PLAN"][0].Plan;
        return plan["Shared Hit Blocks"] + plan["Shared Read Blocks"];
      };
      await pool.query(
        `INSERT INTO lux_records(owner,kind,id,data)
         SELECT 'clerk:user_other_'||n%200,'finding',id,jsonb_build_object('id',id)
         FROM (SELECT n,gen_random_uuid() id FROM generate_series(1,20000) n) others`,
      );
      for (const reader of [reporter, teammate]) {
        const read = await blocks(reader);
        assert(read < 40, `The lookup reads ${read} blocks`);
      }

      await pool.query(
        "DELETE FROM lux_finding_team_members WHERE user_id=$1",
        [teammate.userId],
      );
      await assert.rejects(open(teammate, id), missing);
    } finally {
      await pool.end();
      await db.close();
    }
  },
);
