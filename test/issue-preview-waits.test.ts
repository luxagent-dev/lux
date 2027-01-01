// Failures: a preview waits for one read after another; a missing project or
// finding, or one from another project, gives another answer than before; a
// fixed or closed finding can be previewed; the preview misses a link, an
// unconfirmed request or the state of automatic filing.
import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { pageFixture } from "./page-fixture.ts";
import { previewIssue } from "../src/issue-tracking.ts";

test("an issue preview reads its parts together", async (t) => {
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
    const id = await finding();
    const path = (of: string) => `/projects/${of}/issue-preview`;
    const preview = (findingId: string, of = project) =>
      f.open(path(of), { method: "POST", body: { findingId } });
    const { result, waits } = await f.waits(t, path(project), {
      method: "POST",
      body: { findingId: id },
    });
    const first = await result.json();
    assert.equal(first.route.tracker, "lux");
    assert.equal(first.confirmed, true);
    assert.equal(first.link, null);
    assert.equal(first.pending, false);
    assert.match(first.issue.body, /^Severity: high/);

    // The first thing that is wrong counts.
    const none = randomUUID();
    for (const [findingId, of, message, status] of [
      [none, none, "Project not found.", 404],
      [id, none, "Project not found.", 404],
      [none, project, "finding not found.", 404],
      [id, other, "Finding not found.", 404],
      [
        await finding({ notABugReason: "expected" }),
        project,
        "Choose an open finding.",
        409,
      ],
    ] as const)
      await assert.rejects(previewIssue(f.store, of, findingId), {
        message,
        status,
      });
    const fixed = await finding();
    await f.save("run", {
      fixCheck: { findingId: fixed },
      state: "completed",
      fixResult: { status: "fixed" },
    });
    await assert.rejects(preview(fixed), {
      message: "Choose an open finding.",
    });

    // The same preview inside a transaction, where reads share a connection.
    const inside = await f.store.transaction(() =>
      previewIssue(f.store, project, id),
    );
    assert.equal(inside.preview, first.preview);
    await f.pool.query(
      `INSERT INTO lux_jira_creations(owner,finding_id,site_url,project_key,state)
       VALUES($1,$2,'https://acme.atlassian.net','SHOP','uncertain')`,
      [owner, id],
    );
    assert.equal((await (await preview(id)).json()).pending, true);
    await f.pool.query(
      `INSERT INTO lux_linear_links(owner,finding_id,issue_id,issue_identifier,issue_url)
       VALUES($1,$2,'1','SHOP-9','https://linear.app/acme/issue/SHOP-9')`,
      [owner, id],
    );
    const linked = await (await preview(id)).json();
    assert.equal(linked.pending, false);
    assert.equal(linked.link.key, "SHOP-9");
    assert(waits <= 9, `The preview waited ${waits} times.`);
  } finally {
    await f.close();
  }
});
