// Failures: a workspace settings page asks for its second value only after the
// first; a value belongs to another workspace; a value that was never saved
// loses its default; tokens are shown to somebody who isn't an admin; a save
// checks against old settings or fails inside its transaction.
import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { pageFixture, person } from "./page-fixture.ts";

test(
  "workspace settings pages read their values together",
  { timeout: 120000 },
  async (t) => {
    const f = await pageFixture();
    try {
      const other = `workspace:${randomUUID()}`;
      const page = async (path: string, actor = f.boss) =>
        (await f.open(path, { actor })).json();
      const entry = (await f.waits(t, "/workspace/policy")).waits;

      const defaults = await page("/workspace/data");
      assert.equal(defaults.evidenceDays, 30);
      const { revision, ...settings } = defaults;
      const saved = await (
        await f.open("/workspace/data", {
          method: "PUT",
          body: { ...settings, evidenceDays: 12, expectedRevision: revision },
        })
      ).json();
      assert.equal(saved.evidenceDays, 12);
      assert.notEqual(saved.revision, revision);
      await assert.rejects(
        f.open("/workspace/data", {
          method: "PUT",
          body: { ...settings, evidenceDays: 20, expectedRevision: revision },
        }),
        { status: 409 },
      );
      await f.pool.query(
        "INSERT INTO lux_evidence_retention(owner,days) VALUES($1,3)",
        [other],
      );
      const data = await f.waits(t, "/workspace/data");
      assert.deepEqual(await data.result.json(), saved);
      assert(data.waits <= entry, `data: ${data.waits} waits, not ${entry}`);

      const directory = async () => {
        const { enabled, configured } = await page("/workspace/directory");
        return [enabled, configured];
      };
      assert.deepEqual(await directory(), [false, false]);
      await f.pool.query(
        "INSERT INTO lux_workspaces(owner,name,owner_actor) VALUES($1,'Other',$2)",
        [other, person()],
      );
      await f.pool.query(
        "INSERT INTO lux_workspace_sso(owner,organization_id,connection_id,revision) VALUES($1,'org_other','conn_other',gen_random_uuid())",
        [other],
      );
      assert.deepEqual(await directory(), [false, false]);
      await f.pool.query(
        "INSERT INTO lux_workspace_sso(owner,organization_id,connection_id,revision) VALUES($1,'org_mine','conn_mine',gen_random_uuid())",
        [f.workspace],
      );
      const shown = await f.waits(t, "/workspace/directory");
      assert.deepEqual(await directory(), [false, true]);
      assert.equal((await shown.result.json()).configured, true);
      assert(
        shown.waits <= entry,
        `directory: ${shown.waits} waits, not ${entry}`,
      );

      const viewer = person();
      await f.join(viewer, "viewer");
      for (const owner of [f.workspace, other]) {
        const account = randomUUID();
        await f.pool.query(
          "INSERT INTO lux_workspace_service_accounts(id,owner,name,role,purpose,created_by) VALUES($1,$2,$2,'operator','automation','me')",
          [account, owner],
        );
        await f.pool.query(
          "INSERT INTO lux_customer_tokens(id,owner,name,token_hash,scopes,expires_at,service_account_id) VALUES($1,$2,$2,$3,'{read}',now()+interval '1 day',$4)",
          [randomUUID(), owner, randomUUID(), account],
        );
      }
      const names = (rows: { name: string }[]) => rows.map((row) => row.name);
      const accounts = await f.waits(t, "/workspace/service-accounts");
      const listed = await accounts.result.json();
      assert.deepEqual(names(listed.accounts), [f.workspace]);
      assert.deepEqual(names(listed.tokens), [f.workspace]);
      assert(
        accounts.waits <= entry,
        `accounts: ${accounts.waits} waits, not ${entry}`,
      );
      const limited = await page("/workspace/service-accounts", viewer).catch(
        (error) => {
          assert.equal(error.status, 403);
          return { tokens: [] };
        },
      );
      assert.deepEqual(limited.tokens, []);
    } finally {
      t.mock.restoreAll();
      await f.close();
    }
  },
);
