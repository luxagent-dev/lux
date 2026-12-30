// Failures: changing several things about a bug saves its history one row at a
// time; a change is missing from the history, or appears when nothing changed; an
// old or new value, its type, the reason or the person is wrong; a reason for
// closing gets its own row; a change that is refused leaves history behind.
import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { pageFixture } from "./page-fixture.ts";
import { queryWaits } from "./query-waits.ts";

test(
  "a bug's changes save their history together",
  { timeout: 120000 },
  async (t) => {
    const f = await pageFixture();
    try {
      const id = await f.save("finding", {
        runId: randomUUID(),
        projectId: randomUUID(),
        title: "Cart fails",
        status: "confirmed",
        severity: "high",
        surface: "https://shop.example.com/",
        fingerprint: "f".repeat(64),
      });
      const path = `/findings/${id}/queue`;
      const change = async (body: object) => {
        await f.pool.query("DELETE FROM lux_finding_activity");
        const { statements } = await queryWaits(
          t,
          () => f.open(path, { method: "PUT", body }),
          0,
        );
        const { rows } = await f.pool.query(
          "SELECT owner,finding_id,actor_user_id,kind,from_value,to_value,reason FROM lux_finding_activity ORDER BY kind",
        );
        for (const row of rows) {
          assert.equal(row.owner, f.workspace);
          assert.equal(row.finding_id, id);
          assert.equal(row.actor_user_id, me);
        }
        return {
          inserts: statements.filter((sql) =>
            sql.includes("INSERT INTO lux_finding_activity"),
          ).length,
          rows: rows.map((row) => [
            row.kind,
            row.from_value,
            row.to_value,
            row.reason,
          ]),
        };
      };
      const me = f.boss.slice("clerk:".length);
      const until = new Date(Date.now() + 86400000).toISOString();
      assert.deepEqual(
        await change({
          priority: "high",
          assigneeId: me,
          note: 'It\'s 100% "broken" \\ ☂',
          tags: ["cart", "a,b"],
          snoozedUntil: until,
          reason: "Triage",
        }),
        {
          inserts: 1,
          rows: [
            ["assigneeId", null, me, "Triage"],
            ["note", null, 'It\'s 100% "broken" \\ ☂', "Triage"],
            ["priority", "normal", "high", "Triage"],
            ["snoozedUntil", null, until, "Triage"],
            ["tags", null, ["cart", "a,b"], "Triage"],
          ],
        },
      );
      assert.deepEqual(
        await change({ priority: "low", assigneeId: null, note: null }),
        {
          inserts: 1,
          rows: [
            ["assigneeId", me, null, null],
            ["note", 'It\'s 100% "broken" \\ ☂', null, null],
            ["priority", "high", "low", null],
          ],
        },
      );
      assert.deepEqual(await change({ priority: "low" }), {
        inserts: 0,
        rows: [],
      });
      const states = (await (await f.open("/findings/workflow")).json()).states;
      const canceled = states.find(
        (state: { category: string }) => state.category === "canceled",
      ).key;
      const closed = await change({ state: canceled, reason: "Not ours" });
      assert.equal(closed.inserts, 1);
      assert.deepEqual(
        closed.rows.filter((row) => row[0] === "state"),
        [["state", "triage", canceled, "Not ours"]],
      );
      assert(
        !closed.rows.some((row) =>
          ["closeReason", "notABugReason", "queueState"].includes(row[0]),
        ),
      );
      await f.pool.query("DELETE FROM lux_finding_activity");
      await assert.rejects(
        f.open(path, {
          method: "PUT",
          body: { state: "triage", priority: "high" },
        }),
        /Add a reason/,
      );
      assert.equal(
        (await f.pool.query("SELECT 1 FROM lux_finding_activity")).rowCount,
        0,
      );
    } finally {
      t.mock.restoreAll();
      await f.close();
    }
  },
);
