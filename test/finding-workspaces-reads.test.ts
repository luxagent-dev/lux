// Failures: opening the list of finding workspaces takes the account lock, saves
// again and adds an audit entry every time; a new workspace gets no name, or two
// people who open it first give it two; a saved name is replaced; a token
// without an email address saves a name; another workspace's name is shown.
import test from "node:test";
import assert from "node:assert/strict";
import { pageFixture, person } from "./page-fixture.ts";
import { findingWorkspaces } from "../src/finding-queue.ts";
import { PostgresStore } from "../src/postgres.ts";

const writes = (statements: string[]) =>
  statements.filter(
    (sql) =>
      sql.startsWith("BEGIN") ||
      /advisory_xact_lock|INSERT INTO lux_(?:finding_workspaces|workspace_audit)/.test(
        sql,
      ),
  );

test(
  "opening the finding workspaces again saves nothing",
  { timeout: 120000 },
  async (t) => {
    const f = await pageFixture();
    try {
      const audits = async () =>
        Number(
          (
            await f.pool.query(
              "SELECT count(*) FROM lux_workspace_audit WHERE owner=$1",
              [f.workspace],
            )
          ).rows[0].count,
        );
      const names = async (owner: string) =>
        (
          await f.pool.query(
            "SELECT name FROM lux_finding_workspaces WHERE owner=$1",
            [owner],
          )
        ).rows.map((row) => row.name);
      const [first, second] = await Promise.all([
        f.open("/findings/workspaces"),
        f.open("/findings/workspaces"),
      ]);
      const page = await first.json();
      assert.deepEqual(await second.json(), page);
      assert.deepEqual(
        page.map((row: Record<string, unknown>) => [
          row.owner,
          row.role,
          row.name,
          row.current,
        ]),
        [[f.workspace, "admin", "boss's queue", true]],
      );
      assert.deepEqual(Object.keys(page[0]).sort(), [
        "current",
        "name",
        "owner",
        "role",
        "slug",
      ]);
      assert.deepEqual(await names(f.workspace), ["boss's queue"]);

      const before = await audits();
      const again = await f.waits(t, "/findings/workspaces");
      assert.deepEqual(await again.result.json(), page);
      assert.deepEqual(writes(again.statements), []);
      assert.equal(await audits(), before);

      await f.pool.query(
        "UPDATE lux_finding_workspaces SET name='Shop bugs' WHERE owner=$1",
        [f.workspace],
      );
      assert.equal(
        (await (await f.open("/findings/workspaces")).json())[0].name,
        "Shop bugs",
      );

      const own = person(),
        host = person(),
        nameless = person();
      await f.pool.query(
        "INSERT INTO lux_finding_workspaces(owner,name) VALUES($1,'Host queue')",
        [host],
      );
      for (const owner of [host, nameless])
        await f.pool.query(
          "INSERT INTO lux_finding_team_members(owner,user_id,email,role) VALUES($1,$2,'a@lux.test','member')",
          [owner, own.slice("clerk:".length)],
        );
      const token = await findingWorkspaces(
        new PostgresStore(own, f.pool),
        own.slice("clerk:".length),
      );
      assert.equal(token[0].name, "Shared finding queue");
      assert.deepEqual(await names(own), []);
      const mine = await (
        await f.open("/findings/workspaces", { actor: own, owner: own })
      ).json();
      assert.deepEqual(
        mine.map((row: Record<string, unknown>) => [row.owner, row.name]),
        [
          [own, "boss's queue"],
          ...[
            [host, "Host queue"],
            [nameless, "Shared finding queue"],
          ].sort((a, b) => (a[0]! < b[0]! ? -1 : 1)),
        ],
      );
      assert.deepEqual(await names(nameless), []);
      const visit = { actor: own, owner: own };
      const later = await f.waits(t, "/findings/workspaces", visit);
      assert.deepEqual(await later.result.json(), mine);
      assert.deepEqual(writes(later.statements), []);
    } finally {
      t.mock.restoreAll();
      await f.close();
    }
  },
);
