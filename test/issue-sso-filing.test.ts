// Failures: a skipped filing blames single sign-on for another cause, or still
// does after the requirement ends; the saved rule changes; a skipped filing is
// sent later; a signed-in member can't file by hand.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { enterpriseFixture } from "./enterprise-fixture.ts";
import { installLinearFixture } from "./linear-fixture.ts";
import { deliverProjectIssues } from "../src/issue-dispatch.ts";

test(
  "single sign-on pauses automatic filing and says so only when it is the cause",
  { skip: !process.env.LUX_TEST_DATABASE_URL },
  async (t) => {
    const f = await enterpriseFixture("issue-sso-filing");
    t.after(() => f.close());
    const person = "user_owner",
      sessionId = "sess_company";
    const owner = (
      await f.call(person, "/workspaces", "POST", { name: "Fieldwork" })
    ).data.owner;
    const call = (path: string, method = "GET", body?: unknown) =>
      f.call(person, path, method, body, owner, undefined, {}, sessionId);
    const linear = await installLinearFixture({ owner, pool: f.pool });
    t.after(linear.restore);
    const insert = async (kind: string, data: Record<string, unknown>) => {
      const id = randomUUID();
      await f.pool.query(
        "INSERT INTO lux_records(owner,kind,id,data) VALUES($1,$2,$3,$4)",
        [owner, kind, id, { id, ...data }],
      );
      return id;
    };
    const project = await insert("project", { name: "Shop" });
    const confirm = () =>
      insert("finding", {
        projectId: project,
        status: "confirmed",
        severity: "high",
        title: "Checkout",
        runId: randomUUID(),
        createdAt: new Date().toISOString(),
      });
    const base = `/projects/${project}/issue`;
    const preview = async (findingId: string) => {
      const shown = await call(base + "-preview", "POST", { findingId });
      assert.equal(shown.status, 200, JSON.stringify(shown.data));
      return shown.data;
    };
    const [team] = (await call("/issue-tracking/destinations?tracker=linear"))
      .data;
    const saved = await call(base + "-tracking", "PUT", {
      revision: null,
      tracker: "linear",
      destination: team.destination,
      connection: team.connection,
      mode: "all",
    });
    assert.equal(saved.status, 200, JSON.stringify(saved.data));
    const settings = async () => (await call("/issue-tracking")).data;
    assert.equal((await settings()).automaticPaused, false);

    // Another cause: the company stopped exports while this one waited.
    const other = await confirm();
    await f.pool.query(
      "UPDATE lux_workspace_members SET revoked_at=now() WHERE owner=$1",
      [owner],
    );
    assert.equal(await deliverProjectIssues(1, f.pool), 1);
    await f.pool.query(
      "UPDATE lux_workspace_members SET revoked_at=NULL WHERE owner=$1",
      [owner],
    );

    const revision = randomUUID();
    await f.pool.query(
      "INSERT INTO lux_workspace_sso(owner,organization_id,connection_id,revision,required_since) VALUES($1,'org_fixture','ent_fixture',$2,now())",
      [owner, revision],
    );
    await f.pool.query(
      `INSERT INTO lux_workspace_identity_checks(owner,actor,session_id,kind,revision,generation,value,checked_until)
       SELECT $1,$2,$3,'sso',$4,COALESCE((SELECT generation FROM lux_workspace_identity_generations WHERE owner=$1 AND actor=$2),0),'verified',now()+interval '1 hour'`,
      [owner, "clerk:" + person, sessionId, revision],
    );
    const paused = await confirm();
    assert.equal(await deliverProjectIssues(1, f.pool), 1);
    assert.equal(linear.created.length, 0);

    const shown = await preview(paused);
    assert.equal(shown.delivery, "skipped");
    assert.equal(shown.skippedForSso, true);
    const unknown = await preview(other);
    assert.equal(unknown.delivery, "skipped");
    assert.equal(unknown.skippedForSso, false);
    const now = await settings();
    assert.equal(now.automaticPaused, true);
    assert.equal(now.projects[0].mode, "all", "the rule stays saved");

    // A signed-in member still files by hand.
    const filed = await call(base, "POST", {
      findingId: paused,
      preview: shown.preview,
    });
    assert.equal(filed.status, 200, JSON.stringify(filed.data));
    assert.equal(linear.created.length, 1);

    const late = await confirm();
    await deliverProjectIssues(1, f.pool);
    await f.pool.query(
      "UPDATE lux_workspace_sso SET required_since=NULL WHERE owner=$1",
      [owner],
    );
    assert.equal((await settings()).automaticPaused, false);
    const after = await preview(late);
    assert.equal(after.delivery, "skipped");
    assert.equal(after.skippedForSso, false, "it no longer requires it");
    assert.equal(await deliverProjectIssues(1, f.pool), 0, "no later retry");
    assert.equal(linear.created.length, 1);
  },
);
