// Failures: nothing else in the account can save while Jira creates or looks for
// an issue; two requests for one bug create two issues, or one of them fails; an
// old attempt is sent again, or its issue isn't linked once Jira shows it; access
// lost while Jira answers still saves a link; a bug or an account deleted during the wait gets a link; a refusal or a lost answer is not
// remembered; a deadlock between the bug's lock and the account's.
import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { randomUUID } from "node:crypto";
import { pageFixture, person } from "./page-fixture.ts";

test(
  "creating a Jira issue leaves the account free while Jira answers",
  { timeout: 120000 },
  async () => {
    const f = await pageFixture();
    process.env.LUX_RUNTIME = "local";
    const owner = person();
    const locked = { search: [] as boolean[], issue: [] as boolean[] };
    let during: undefined | (() => Promise<unknown>);
    let created = 0;
    let visible = "";
    let answer: "created" | "refused" | "lost" = "created";
    // Another save can hold the account for a moment, but not for this long.
    const isLocked = async () => {
      for (let attempt = 0; attempt < 10; attempt++) {
        const { rows } = await f.db.pool.query(
          "SELECT pg_try_advisory_xact_lock(hashtextextended($1,0)) AS free",
          [owner],
        );
        if (rows[0].free) return false;
        await new Promise((done) => setTimeout(done, 30));
      }
      return true;
    };
    const server = createServer(async (req, res) => {
      for await (const _ of req);
      const reply = (status: number, data: unknown) => {
        res.writeHead(status, { "content-type": "application/json" });
        res.end(JSON.stringify(data));
      };
      if (req.url === "/rest/api/3/project/FW")
        return reply(200, {
          key: "FW",
          name: "Fieldwork",
          issueTypes: [{ id: "1", name: "Bug", subtask: false }],
        });
      const kind = req.url === "/rest/api/3/issue" ? "issue" : "search";
      const held = await isLocked();
      locked[kind].push(held);
      if (!held) await during?.();
      await new Promise((done) => setTimeout(done, 30));
      if (kind === "search") {
        const mark = { type: "link", attrs: { href: visible } };
        const description = { content: [{ content: [{ marks: [mark] }] }] };
        return reply(200, {
          issues: visible ? [{ key: "FW-11", fields: { description } }] : [],
          isLast: true,
        });
      }
      if (answer === "refused") return reply(400, {});
      created++;
      if (answer === "lost") return res.destroy();
      reply(201, { key: `FW-${created}` });
    });
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    try {
      const { port } = server.address() as { port: number };
      const call = (path: string, method: string, body?: unknown) =>
        f
          .open(path, { actor: owner, owner, method, body })
          .then((response) => response.json());
      await call("/integrations/jira", "PUT", {
        siteUrl: `http://127.0.0.1:${port}`,
        email: "qa@lux.test",
        apiToken: "synthetic-token",
        projectKey: "FW",
      });
      const projectId = await f.save("project", { name: "Shop" }, owner);
      const finding = () =>
        f.save(
          "finding",
          {
            title: "Cart is empty",
            surface: "Cart",
            status: "confirmed",
            severity: "high",
            projectId,
            runId: randomUUID(),
            evidenceIds: [],
          },
          owner,
        );
      const send = (id: string) => call(`/findings/${id}/jira`, "POST", {});
      const saved = async (table: string, id: string) =>
        (
          await f.pool.query(
            `SELECT * FROM ${table} WHERE owner=$1 AND finding_id=$2`,
            [owner, id],
          )
        ).rows;
      const old = (id: string) =>
        f.pool.query(
          "UPDATE lux_jira_creations SET created_at=now()-interval '2 minutes' WHERE owner=$1 AND finding_id=$2",
          [owner, id],
        );

      const first = await finding();
      assert.equal((await send(first)).key, "FW-1");
      assert.deepEqual(locked, { search: [], issue: [false] });
      assert.equal((await send(first)).key, "FW-1");
      assert.equal(locked.issue.length, 1);
      assert.equal((await saved("lux_jira_creations", first)).length, 0);

      // Many requests for one bug create one issue, and all get its link.
      const shared = await finding();
      const links = await Promise.all(
        Array.from({ length: 6 }, () => send(shared)),
      );
      assert.deepEqual(
        links.map((link) => link.key),
        Array(6).fill("FW-2"),
      );
      assert.equal(created, 2);
      // More bugs at once than there are database connections.
      const many = await Promise.all(Array.from({ length: 8 }, finding));
      const keys = await Promise.all(many.map((id) => send(id)));
      assert.equal(new Set(keys.map((link) => link.key)).size, 8);
      assert.equal(created, 10);

      // A refusal can be repeated at once. A lost answer can't.
      const refused = await finding();
      answer = "refused";
      await assert.rejects(send(refused), { status: 502 });
      assert.equal((await saved("lux_jira_creations", refused)).length, 0);
      const lost = await finding();
      answer = "lost";
      await assert.rejects(send(lost), { status: 502 });
      const [attempt] = await saved("lux_jira_creations", lost);
      assert.equal(attempt.state, "uncertain");
      answer = "created";
      assert.equal(created, 11);
      await assert.rejects(send(lost), /has not confirmed this request/);
      assert.equal(created, 11);
      // Later requests look again, and never send it again.
      await old(lost);
      const again = await Promise.allSettled([send(lost), send(lost)]);
      assert(again.every((result) => result.status === "rejected"));
      assert.equal(created, 11);
      assert.deepEqual(await saved("lux_jira_links", lost), []);
      // Settings that change while Jira looks for it keep it unlinked.
      const source = `${process.env.APP_ORIGIN}/#finding/${lost}`;
      visible = source;
      const settings = randomUUID();
      during = async () => {
        during = undefined;
        await f.pool.query(
          `INSERT INTO lux_issue_routes(owner,project_id,actor,tracker,destination,label,connection,mode,revision)
           VALUES($1,$2,$1,'jira','FW','Fieldwork','other','manual',$3)`,
          [owner, projectId, settings],
        );
      };
      await assert.rejects(send(lost), /issue settings/);
      assert.deepEqual(await saved("lux_jira_links", lost), []);
      await f.pool.query("DELETE FROM lux_issue_routes WHERE revision=$1", [
        settings,
      ]);
      // Two requests at once link it once Jira shows it.
      const found = await Promise.all([send(lost), send(lost)]);
      assert.deepEqual(
        found.map((link) => link.key),
        ["FW-11", "FW-11"],
      );
      assert.equal(created, 11);
      assert.equal((await saved("lux_jira_links", lost)).length, 1);

      // A bug or an account that is deleted meanwhile gets no link.
      const deleted = await finding();
      during = () =>
        f.pool.query("DELETE FROM lux_records WHERE id=$1", [deleted]);
      await assert.rejects(send(deleted), { status: 404 });
      assert.deepEqual(await saved("lux_jira_links", deleted), []);
      const closed = await finding();
      during = () =>
        f.pool.query(
          `INSERT INTO lux_openai_keys(owner,value,validated,deleted_at) VALUES($1,'',false,now())
           ON CONFLICT(owner) DO UPDATE SET deleted_at=now()`,
          [owner],
        );
      await assert.rejects(send(closed));
      assert.deepEqual(await saved("lux_jira_links", closed), []);
      assert.equal(locked.issue.some(Boolean), false);
      assert.equal(locked.search.some(Boolean), false);
      assert(locked.search.length > 0);
    } finally {
      delete process.env.LUX_RUNTIME;
      server.close();
      await f.close();
    }
  },
);
