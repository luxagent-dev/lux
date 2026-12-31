import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import test from "node:test";
import { enterpriseFixture } from "./enterprise-fixture.ts";

test(
  "Jira finding links",
  { skip: !process.env.LUX_TEST_DATABASE_URL },
  async (t) => {
    const f = await enterpriseFixture("jira");
    t.after(() => f.close());
    process.env.LUX_RUNTIME = "local";
    const issues: {
      key: string;
      fields: {
        description: {
          content: {
            content: { marks?: { type: string; attrs: { href: string } }[] }[];
          }[];
        };
      };
    }[] = [];
    let mode: "normal" | "lost" | "rejected" | "offline" = "normal";
    let searches = 0;
    let visible = true;
    let searchStatus = 200;
    let searchProject = "FW";
    const server = createServer(async (req, res) => {
      let body = "";
      for await (const chunk of req) body += chunk;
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
      if (req.method === "POST" && req.url === "/rest/api/3/search/jql") {
        searches++;
        const { jql, fields, nextPageToken } = JSON.parse(body);
        assert(jql.startsWith(`project = "${searchProject}"`));
        if (searchStatus !== 200) return reply(searchStatus, {});
        assert.deepEqual(fields, ["description"]);
        if (!visible) return reply(200, { issues: [], isLast: true });
        if (issues.length > 1 && !nextPageToken)
          return reply(200, {
            issues: issues.slice(0, -1),
            nextPageToken: "last",
            isLast: false,
          });
        return reply(200, { issues: issues.slice(-1), isLast: true });
      }
      if (
        req.method === "GET" &&
        req.url === "/rest/api/3/issue/FW-99?fields=project"
      )
        return reply(200, { key: "FW-99", fields: { project: { key: "FW" } } });
      if (req.method === "POST" && req.url === "/rest/api/3/issue") {
        assert.equal(JSON.parse(body).fields.project.key, "FW");
        if (mode === "rejected") return reply(400, {});
        if (mode === "offline") return reply(503, {});
        const key = `FW-${issues.length + 1}`;
        issues.push({ key, fields: JSON.parse(body).fields });
        if (mode === "lost") return res.destroy();
        return reply(201, { key });
      }
      reply(404, {});
    });
    await new Promise<void>((resolve) =>
      server.listen(0, "127.0.0.1", resolve),
    );
    t.after(() => {
      server.close();
    });
    const address = server.address();
    assert(address && typeof address !== "string");
    const siteUrl = `http://127.0.0.1:${address.port}`;
    const admin = "user_jira";
    const operator = "user_operator";
    const company = (
      await f.call(admin, "/workspaces", "POST", { name: "Fieldwork" })
    ).data.owner;
    assert(company);
    const invitation = await f.call(
      admin,
      "/workspace/invitations",
      "POST",
      { email: `${operator}@example.test`, role: "operator" },
      company,
    );
    assert.equal(
      (
        await f.call(operator, "/workspace/invitations/accept", "POST", {
          token: invitation.data.token,
        })
      ).status,
      200,
    );
    for (const workspace of [undefined, company]) {
      const owner = workspace || `clerk:${admin}`;
      const connect = await f.call(
        admin,
        "/integrations/jira",
        "PUT",
        {
          siteUrl,
          email: "qa@example.test",
          apiToken: "test-token",
          projectKey: "FW",
        },
        workspace,
      );
      assert.equal(connect.status, 200, JSON.stringify(connect.data));
      const finding = async () => {
        const id = randomUUID();
        await f.pool.query(
          "INSERT INTO lux_records(owner,kind,id,data) VALUES($1,'finding',$2,$3)",
          [
            owner,
            id,
            {
              id,
              projectId: randomUUID(),
              runId: randomUUID(),
              title: "Cart total",
              surface: "Cart",
              severity: "high",
              status: "confirmed",
              expected: "One price",
              actual: "Two prices",
              steps: "Open cart",
              evidenceIds: [],
              createdAt: new Date().toISOString(),
            },
          ],
        );
        return id;
      };
      const create = (id: string) =>
        f.call(
          workspace ? operator : admin,
          `/findings/${id}/jira`,
          "POST",
          {},
          workspace,
        );
      const context = workspace ? "company operator" : "personal";
      for (const link of [
        "current",
        "legacy",
        ...(workspace ? ["renamed"] : []),
      ]) {
        await t.test(
          `${context} recovers the saved issue after a lost response with a ${link} link`,
          async () => {
            const id = await finding();
            const before = issues.length;
            mode = "lost";
            assert.equal((await create(id)).status, 502);
            assert.equal(issues.length, before + 1);
            mode = "normal";
            const issue = issues[before]!;
            const mark = issue.fields.description.content
              .at(-1)
              ?.content[0]?.marks?.find((m) => m.type === "link");
            assert(mark);
            assert.match(mark.attrs.href, /\/finding\/[^/]+$/);
            if (link === "renamed") {
              assert.match(mark.attrs.href, /\/fieldwork\/finding\/FIE-\d+$/);
              const renamed = await f.call(
                admin,
                "/workspace",
                "PUT",
                { name: "Meadow" },
                workspace,
              );
              assert.equal(renamed.status, 200);
              assert.equal(renamed.data.slug, "meadow");
            }
            if (link === "legacy") {
              mark.attrs.href = `${process.env.APP_ORIGIN}/#finding/${id}`;
            }
            const result = await create(id);
            assert.equal(result.status, 200);
            assert.equal(issues.length, before + 1);
            assert.equal(result.data.key, issue.key);
          },
        );
      }
      await t.test(
        `${context} shares a link across simultaneous requests`,
        async () => {
          const id = await finding();
          const before = issues.length;
          const [a, b] = await Promise.all([create(id), create(id)]);
          assert.equal(a.status, 200);
          assert.equal(b.status, 200);
          assert.deepEqual(a.data, b.data);
          assert.equal(issues.length, before + 1);
        },
      );
      await t.test(
        `${context} retries a rejected issue immediately`,
        async () => {
          const id = await finding();
          const before = issues.length;
          mode = "rejected";
          assert.equal((await create(id)).status, 502);
          mode = "normal";
          assert.equal((await create(id)).status, 200);
          assert.equal(issues.length, before + 1);
        },
      );
      await t.test(
        `${context} never repeats an uncertain write after an empty search`,
        async () => {
          const id = await finding();
          const before = issues.length;
          const count = searches;
          mode = "offline";
          assert.equal((await create(id)).status, 502);
          mode = "normal";
          visible = false;
          const waiting = await create(id);
          assert.equal(waiting.status, 409);
          assert.equal(
            waiting.data.error,
            "Jira has not confirmed this request. Check Jira and link the issue by key.",
          );
          assert.equal(issues.length, before);
          await f.pool.query(
            "UPDATE lux_jira_creations SET created_at=now()-interval '2 minutes' WHERE owner=$1 AND finding_id=$2",
            [owner, id],
          );
          searchStatus = 503;
          assert.equal((await create(id)).status, 502);
          assert.equal(issues.length, before);
          searchStatus = 200;
          assert.equal((await create(id)).status, 409);
          visible = true;
          assert.equal(searches, count + 3);
          const link = (jiraKey: string) =>
            f.call(
              workspace ? operator : admin,
              `/findings/${id}/jira`,
              "POST",
              { jiraKey },
              workspace,
            );
          assert.equal((await link("OTHER-99")).status, 409);
          assert.equal((await link("FW-99")).data.key, "FW-99");
          assert.equal((await create(id)).data.key, "FW-99");
          assert.equal(issues.length, before);
        },
      );
      for (const project of ["OLD", "FW"]) {
        for (const status of [400, 404, 401, 403, 422, 429, 500, 503]) {
          await t.test(
            `${context} searches ${project} with Jira response ${status}`,
            async () => {
              const id = await finding();
              await f.pool.query(
                `INSERT INTO lux_jira_creations(owner,finding_id,site_url,project_key,state,created_at)
               VALUES($1,$2,$3,$4,'uncertain',now()-interval '2 minutes')`,
                [owner, id, siteUrl, project],
              );
              const before = issues.length;
              searchProject = project;
              searchStatus = status;
              const result = await create(id);
              searchStatus = 200;
              const missingOldSpace =
                project === "OLD" && (status === 400 || status === 404);
              assert.equal(
                result.status,
                missingOldSpace
                  ? 409
                  : [401, 403, 404].includes(status)
                    ? 400
                    : 502,
              );
              assert.equal(issues.length, before);
            },
          );
        }
      }
    }
  },
);
