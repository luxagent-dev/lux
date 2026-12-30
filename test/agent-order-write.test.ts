// Failures: moving an agent runs a statement for every agent it renumbers; the
// new order loses or repeats an agent; an archived, other project's or other
// customer's agent changes; an agent that keeps its place is written; a move
// leaves the audit log short; settings other than the order change.
import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { performanceDatabase } from "./performance-database.ts";
import { database, PostgresStore } from "../src/postgres.ts";
import { organizeAgent } from "../src/agent-organization.ts";
import type { Agent } from "../src/domain.ts";

test(
  "moving an agent saves the new order in one statement",
  { timeout: 120000 },
  async () => {
    const db = await performanceDatabase();
    process.env.DATABASE_URL = db.url;
    const pool = database();
    const account = async (count: number) => {
      const store = new PostgresStore(`clerk:user_${randomUUID()}`, pool);
      const agents = Array.from({ length: count }, (_, index) => ({
        id: randomUUID(),
        // The newest agent comes first until someone moves one.
        createdAt: new Date(
          Date.UTC(2026, 0, 1, 0, count - index),
        ).toISOString(),
        name: `Agent ${index}`,
        task: "Test the checkout",
        projectId: randomUUID(),
      }));
      await pool.query(
        `INSERT INTO lux_records(owner,kind,id,data)
         SELECT $1,'agent',(agent->>'id')::uuid,agent FROM jsonb_array_elements($2::jsonb) agent`,
        [store.owner, JSON.stringify(agents)],
      );
      const saved = async () => {
        const { rows } = await pool.query(
          `SELECT data FROM lux_records WHERE owner=$1 AND kind='agent'
           ORDER BY (data->>'listOrder')::int NULLS FIRST,data->>'createdAt' DESC`,
          [store.owner],
        );
        return rows.map((row) => row.data as Agent & { updatedAt?: string });
      };
      // Statements sent to Postgres while one agent moves.
      const move = async (index: number, direction: "up" | "down") => {
        let statements = 0;
        const audited: string[] = [];
        const note = store.noteAuditResource.bind(store);
        store.noteAuditResource = (kind, id, operation) => {
          audited.push(`${operation} ${kind} ${id}`);
          note(kind, id, operation);
        };
        const query = store.query.bind(store);
        store.query = async (...args: Parameters<typeof query>) => {
          statements++;
          return query(...args);
        };
        const moved = await organizeAgent(store, agents[index]!.id, {
          action: "move",
          direction,
        });
        store.query = query;
        store.noteAuditResource = note;
        return { moved, statements, audited };
      };
      return { store, agents, saved, move };
    };
    const names = (agents: Agent[]) => agents.map((agent) => agent.name);
    try {
      const small = await account(4),
        other = await account(2);
      const before = await other.saved();
      await pool.query(
        `UPDATE lux_records SET data=data||'{"archivedAt":"2026-01-02T00:00:00.000Z"}' WHERE id=$1`,
        [small.agents[1]!.id],
      );
      const { moved, audited } = await small.move(3, "up");
      assert.deepEqual(
        audited,
        [0, 3, 2].map((index) => `update agent ${small.agents[index]!.id}`),
      );
      assert.equal(moved.id, small.agents[3]!.id);
      assert.equal(moved.listOrder, 2);
      const [archived, ...active] = await small.saved();
      assert.equal(archived!.name, "Agent 1");
      assert.equal(archived!.listOrder, undefined);
      assert.equal(archived!.updatedAt, undefined);
      assert.deepEqual(names(active), ["Agent 0", "Agent 3", "Agent 2"]);
      assert.deepEqual(
        active.map((agent) => agent.listOrder),
        [1, 2, 3],
      );
      for (const { listOrder: _, updatedAt, ...agent } of active) {
        assert(updatedAt);
        assert.deepEqual(
          agent,
          small.agents.find((item) => item.id === agent.id),
        );
      }
      assert.deepEqual(await other.saved(), before);

      // The next move writes only the two agents that trade places.
      await new Promise((resolve) => setTimeout(resolve, 5));
      assert.deepEqual(
        (await small.move(2, "up")).audited,
        [2, 3].map((index) => `update agent ${small.agents[index]!.id}`),
      );
      const [, ...again] = await small.saved();
      assert.deepEqual(names(again), ["Agent 0", "Agent 2", "Agent 3"]);
      assert.deepEqual(again[0], active[0]);
      assert.notEqual(again[1]!.updatedAt, active[2]!.updatedAt);
      // Moving past either end changes nothing.
      await small.move(0, "up");
      await small.move(3, "down");
      assert.deepEqual((await small.saved()).slice(1), again);

      const large = await account(150);
      const few = (await other.move(0, "down")).statements,
        many = (await large.move(5, "down")).statements;
      assert.equal(
        many,
        few,
        `Two agents take ${few} statements; 150 take ${many}`,
      );
      const order = names(await large.saved());
      assert.equal(new Set(order).size, 150);
      assert.deepEqual(order.slice(4, 8), [
        "Agent 4",
        "Agent 6",
        "Agent 5",
        "Agent 7",
      ]);
    } finally {
      await pool.end();
      await db.close();
    }
  },
);
