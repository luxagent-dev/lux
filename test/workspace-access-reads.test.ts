// Failures: every request in a company workspace asks the database three times
// in a row who may open it; a removed member, a stranger or a deleted workspace
// gets in; a role is not the saved one; required company sign-in or a company
// directory is skipped; a personal account pays for any of this.
import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { Client } from "pg";
import { performanceDatabase } from "./performance-database.ts";
import { csrf, hostedAPI } from "../src/hosted-api.ts";
import { database, PostgresStore } from "../src/postgres.ts";

test(
  "a company workspace checks access with one question",
  { timeout: 120000 },
  async (t) => {
    const db = await performanceDatabase();
    Object.assign(process.env, {
      DATABASE_URL: db.url,
      APP_ORIGIN: "https://lux.test",
      LUX_CSRF_SECRET: "workspace-access-secret-value-1234567890",
      LUX_ENCRYPTION_KEY: randomBytes(32).toString("base64"),
    });
    const pool = database();
    const person = () => `clerk:user_${randomUUID().replaceAll("-", "")}`;
    const [boss, viewer, stranger] = [person(), person(), person()];
    const workspace = `workspace:${randomUUID()}`;
    const project = randomUUID();
    const call = (
      actor: string,
      path = `/projects/${project}`,
      method = "GET",
      owner = workspace,
    ) =>
      hostedAPI(
        new Request(`https://lux.test/api${path}`, {
          method,
          headers: {
            origin: "https://lux.test",
            "content-type": "application/json",
            "x-lux-csrf": csrf(actor),
            "x-lux-workspace": owner,
          },
          ...(method === "GET" ? {} : { body: "{}" }),
        }),
        actor,
        undefined,
        new PostgresStore(actor, pool),
      );
    try {
      await pool.query(
        "INSERT INTO lux_workspaces(owner,name,owner_actor) VALUES($1,'Company',$2)",
        [workspace, boss],
      );
      for (const [actor, role] of [
        [boss, "admin"],
        [viewer, "viewer"],
      ])
        await pool.query(
          "INSERT INTO lux_workspace_members(id,owner,actor,role) VALUES($1,$2,$3,$4)",
          [randomUUID(), workspace, actor, role],
        );
      for (const owner of [workspace, boss])
        await pool.query(
          "INSERT INTO lux_records(owner,kind,id,data) VALUES($1,'project',$2,$3)",
          [
            owner,
            owner === boss ? randomUUID() : project,
            { id: project, name: "Shop", origin: "https://shop.example.com" },
          ],
        );
      assert.equal((await call(viewer)).status, 200);

      const access: string[] = [];
      const query = Client.prototype.query;
      t.mock.method(Client.prototype, "query", function (
        this: Client,
        ...args: unknown[]
      ) {
        const text = String((args[0] as { text?: string })?.text ?? args[0]);
        if (/lux_workspace_(?:members|sso|directory)\b/.test(text))
          access.push(text);
        return Reflect.apply(query, this, args);
      } as typeof query);
      assert.equal((await call(viewer)).status, 200);
      assert.equal(access.length, 1, `asked ${access.length} times`);
      access.length = 0;
      assert.equal((await call(boss, "/projects", "GET", boss)).status, 200);
      assert.equal(access.length, 0);
      t.mock.restoreAll();

      const refused = (actor: string, message: RegExp, path?: string) =>
        assert.rejects(
          call(actor, path),
          (error: Error & { status: number }) => {
            assert.equal(error.status, 403);
            assert.match(error.message, message);
            return true;
          },
        );
      await refused(stranger, /do not have access/);
      await assert.rejects(call(viewer, "/projects", "POST"), { status: 403 });

      await pool.query(
        "INSERT INTO lux_workspace_sso(owner,organization_id,connection_id,revision) VALUES($1,'org_fixture','ent_fixture',$2)",
        [workspace, randomUUID()],
      );
      assert.equal((await call(viewer)).status, 200);
      await pool.query(
        "INSERT INTO lux_workspace_directory(owner,enabled,roles,revision) VALUES($1,true,$2,$3)",
        [
          workspace,
          JSON.stringify({ "org:admin": "admin", "org:member": "viewer" }),
          randomUUID(),
        ],
      );
      await refused(viewer, /SSO must remain enabled/);
      await pool.query(
        "UPDATE lux_workspace_sso SET required_since=now() WHERE owner=$1",
        [workspace],
      );
      await refused(viewer, /Sign in through company SSO/);
      await pool.query("DELETE FROM lux_workspace_directory WHERE owner=$1", [
        workspace,
      ]);
      await refused(boss, /Sign in through company SSO/);
      await pool.query("DELETE FROM lux_workspace_sso WHERE owner=$1", [
        workspace,
      ]);
      assert.equal((await call(viewer)).status, 200);

      await pool.query(
        "UPDATE lux_workspace_members SET revoked_at=now() WHERE owner=$1 AND actor=$2",
        [workspace, viewer],
      );
      await refused(viewer, /do not have access/);
      await pool.query(
        "UPDATE lux_workspaces SET deleted_at=now() WHERE owner=$1",
        [workspace],
      );
      await assert.rejects(call(boss));
    } finally {
      t.mock.restoreAll();
      await pool.end();
      await db.close();
    }
  },
);
