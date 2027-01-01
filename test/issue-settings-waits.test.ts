// Failures: the issue settings pages wait for one read after another; a missing
// project shows an empty page; an example belongs to another finding, or shows
// for a finding that has an issue already; a required company sign-in doesn't
// pause automatic issues; a connected tracker is missing.
import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { pageFixture } from "./page-fixture.ts";
import { seal } from "../src/secrets.ts";

test("the issue settings pages read their parts together", async (t) => {
  const f = await pageFixture();
  try {
    const owner = f.workspace;
    const project = await f.save("project", { name: "Shop" });
    const other = await f.save("project", { name: "Blog" });
    const finding = (data: object = {}) =>
      f.save("finding", {
        projectId: project,
        status: "confirmed",
        severity: "high",
        title: "Broken cart",
        ...data,
      });
    const older = await finding();
    const newest = await finding({ severity: "low" });
    await f.pool.query(
      `INSERT INTO lux_linear_connections(owner,workspace_id,workspace_name,access_box,refresh_box,expires_at)
       VALUES($1,'acme','Acme',$2,$2,now()+interval '1 day')`,
      [owner, seal("token", `${owner}:linear:access`)],
    );
    await f.pool.query(
      `INSERT INTO lux_jira_connections(owner,site_url,project_key,project_name,email,token_box,issue_type_id)
       VALUES($1,'https://acme.atlassian.net','SHOP','Shop board','a@lux.test',$2,'10004')`,
      [owner, seal("token", `${owner}:jira:token`)],
    );
    const path = `/projects/${project}/issue-tracking`;
    const page = await f.waits(t, path);
    const data = await page.result.json();
    assert.equal(data.route.name, "Shop");
    assert.deepEqual(
      data.findings.map(({ id }: { id: string }) => id),
      [newest, older],
    );
    assert.deepEqual(data.volume, { high: 1, all: 2 });
    for (const tracker of ["linear", "jira", "github"]) {
      const example = data.examples[tracker];
      assert(example.sourceUrl, tracker);
      assert.match(example.body, /^Severity: low/);
      assert.equal(
        example.jira?.issueTypeId,
        tracker === "jira" ? "10004" : undefined,
      );
    }

    const settings = await f.waits(t, "/issue-tracking");
    const all = await settings.result.json();
    assert.deepEqual(
      all.projects.map(({ name }: { name: string }) => name),
      ["Blog", "Shop"],
    );
    assert.equal(all.automaticPaused, false);
    assert.deepEqual(all.connected, {
      linear: "Acme",
      jira: "Shop board",
      github: "",
    });

    // An open finding with an issue is no example.
    await f.pool.query(
      `INSERT INTO lux_jira_links(owner,finding_id,issue_key,issue_url)
       SELECT $1,id,'SHOP-'||sequence,'https://acme.atlassian.net/browse/SHOP-1' FROM lux_records WHERE owner=$1 AND kind='finding'`,
      [owner],
    );
    const linked = await (await f.open(path)).json();
    assert.equal(linked.examples, undefined);
    assert.equal(linked.findings.length, 2);
    const empty = await (
      await f.open(`/projects/${other}/issue-tracking`)
    ).json();
    assert.equal(empty.examples, undefined);
    assert.deepEqual(empty.findings, []);
    await assert.rejects(f.open(`/projects/${randomUUID()}/issue-tracking`), {
      message: "Project not found.",
      status: 404,
    });
    assert(page.waits <= 9, `The project page waited ${page.waits} times.`);
    assert(
      settings.waits <= 5,
      `The settings page waited ${settings.waits} times.`,
    );
  } finally {
    await f.close();
  }
});
