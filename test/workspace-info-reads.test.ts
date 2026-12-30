// Failures: the members page checks access again and reads the directory
// settings twice; it asks for its name, members and invitations one after
// another; a removed member, an expired invitation or another company's people
// show; a stranger opens it; a write skips its access check.
import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { pageFixture, person } from "./page-fixture.ts";

test(
  "the members page asks for its lists together",
  { timeout: 120000 },
  async (t) => {
    const f = await pageFixture();
    try {
      const other = `workspace:${randomUUID()}`;
      const [viewer, former, stranger] = [person(), person(), person()];
      await f.pool.query(
        "INSERT INTO lux_workspaces(owner,name,owner_actor) VALUES($1,'Other',$2)",
        [other, stranger],
      );
      await f.pool.query(
        "INSERT INTO lux_workspace_members(id,owner,actor,email,role) VALUES($1,$2,$3,'stranger@lux.test','admin')",
        [randomUUID(), other, stranger],
      );
      await f.join(viewer, "viewer");
      await f.join(former, "operator");
      await f.pool.query(
        "UPDATE lux_workspace_members SET revoked_at=now() WHERE actor=$1",
        [former],
      );
      const invite = (email: string, days: number, owner = f.workspace) =>
        f.pool.query(
          `INSERT INTO lux_workspace_invitations(id,owner,email,role,token_hash,created_by,expires_at)
           VALUES($1,$2,$3,'viewer',$4,$5,now()+make_interval(days=>$6))`,
          [
            randomUUID(),
            owner,
            email,
            randomUUID(),
            owner === other ? stranger : f.boss,
            days,
          ],
        );
      await invite("new@lux.test", 3);
      await invite("late@lux.test", -1);
      await invite("theirs@lux.test", 3, other);

      const read = await f.waits(t, "/workspace");
      assert.equal(read.result.status, 200);
      const page = await read.result.json();
      assert.equal(page.name, "Company");
      assert.equal(page.ownerActor, f.boss);
      assert.equal(page.ownerActive, true);
      assert.equal(page.directoryEnabled, false);
      assert.equal(page.role, "admin");
      assert.deepEqual(
        page.members.map((item: { actor: string }) => item.actor),
        [f.boss, viewer],
      );
      assert.deepEqual(
        page.invitations.map((item: { email: string }) => item.email),
        ["new@lux.test"],
      );
      assert.equal(
        read.statements.filter((sql) =>
          sql.startsWith("SELECT * FROM (SELECT d.*"),
        ).length,
        1,
      );
      assert(read.waits <= 7, `${read.waits} waits`);

      const shown = await (
        await f.open("/workspace", { actor: viewer })
      ).json();
      assert.equal(shown.ownerActive, true);

      const status = { status: 403 };
      await assert.rejects(f.open("/workspace", { actor: stranger }), status);
      await assert.rejects(f.open("/workspace", { actor: former }), status);
      const rename = { method: "PUT", body: { name: "Renamed" } };
      await assert.rejects(
        f.open("/workspace", { ...rename, actor: viewer }),
        status,
      );
      assert.equal((await f.open("/workspace", rename)).status, 200);
      await f.pool.query(
        "UPDATE lux_workspace_members SET role='viewer' WHERE actor=$1",
        [f.boss],
      );
      // Access that ends while the request runs stops the page and the write.
      const leaver = person();
      const accessChecks = async (options: object, last: number) => {
        await f.pool.query("DELETE FROM lux_workspace_members WHERE actor=$1", [
          leaver,
        ]);
        await f.join(leaver, "admin");
        const query = f.pool.query.bind(f.pool);
        let checks = 0;
        const mocked = t.mock.method(f.pool, "query", (async (
          ...args: unknown[]
        ) => {
          const result = await Reflect.apply(query, undefined, args);
          if (
            /lux_workspace_members m JOIN/.test(String(args[0])) &&
            ++checks === last
          )
            await query(
              "UPDATE lux_workspace_members SET revoked_at=now() WHERE actor=$1",
              [leaver],
            );
          return result;
        }) as unknown as typeof f.pool.query);
        const open = f.open("/workspace", { ...options, actor: leaver });
        if (last) await assert.rejects(open, status);
        else await open;
        mocked.mock.restore();
        return checks;
      };
      for (const options of [
        {},
        { method: "PUT", body: { name: "Renamed" } },
      ]) {
        const checks = await accessChecks(options, 0);
        for (let last = 1; last < checks; last++)
          await accessChecks(options, last);
      }
      const seen = await (await f.open("/workspace", { actor: viewer })).json();
      assert.equal(seen.name, "Renamed");
      assert.equal(seen.ownerActive, false);
      assert.equal(seen.role, "viewer");
    } finally {
      t.mock.restoreAll();
      await f.close();
    }
  },
);
