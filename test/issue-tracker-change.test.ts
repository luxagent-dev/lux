import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import test from "node:test";
import { enterpriseFixture } from "./enterprise-fixture.ts";
import { installLinearFixture } from "./linear-fixture.ts";
import { runIssueAction } from "../src/issue-tracking.ts";
import { PostgresStore } from "../src/postgres.ts";

test(
  "personal projects keep issue access and pending requests across trackers",
  { skip: !process.env.LUX_TEST_DATABASE_URL },
  async (t) => {
    const f = await enterpriseFixture("issue-tracker-change");
    t.after(() => f.close());
    process.env.LUX_RUNTIME = "local";
    const actor = "user_owner",
      member = "user_queue",
      leaving = "user_leaving",
      owner = "clerk:" + actor;
    const linear = await installLinearFixture({ owner, pool: f.pool });
    t.after(linear.restore);
    let space = "FW",
      outage = false,
      searchOutage = 0,
      found: { key: string; href: string } | undefined;
    const sent: unknown[] = [];
    const server = createServer(async (req, res) => {
      let body = "";
      for await (const chunk of req) body += chunk;
      res.setHeader("content-type", "application/json");
      const reply = (value: unknown, status = 200) => {
        res.statusCode = status;
        res.end(JSON.stringify(value));
      };
      if (req.url === "/rest/api/3/project/" + space)
        return req.headers.authorization
          ? reply({
              key: space,
              name: space,
              issueTypes: [{ id: "1", name: "Bug", subtask: false }],
            })
          : reply({}, 403);
      const issue = req.url?.match(/issue\/([A-Z]+)-\d+\?fields=project$/);
      if (issue)
        return reply({
          key: req.url!.split("/").at(-1)!.split("?")[0],
          fields: { project: { key: issue[1] } },
        });
      if (req.url === "/rest/api/3/search/jql" && searchOutage)
        return reply({}, searchOutage);
      if (req.url === "/rest/api/3/search/jql")
        return reply({
          isLast: true,
          issues: found
            ? [
                {
                  key: found.key,
                  fields: {
                    description: {
                      content: [
                        {
                          content: [
                            {
                              marks: [
                                { type: "link", attrs: { href: found.href } },
                              ],
                            },
                          ],
                        },
                      ],
                    },
                  },
                },
              ]
            : [],
        });
      if (req.url === "/rest/api/3/issue") {
        sent.push(JSON.parse(body));
        return outage ? reply({}, 503) : reply({ key: `${space}-12` });
      }
      reply({}, 404);
    });
    await new Promise<void>((resolve) =>
      server.listen(0, "127.0.0.1", resolve),
    );
    t.after(() => {
      server.close();
    });
    const address = server.address();
    assert(address && typeof address !== "string");
    const call = (path: string, method = "GET", body?: unknown, who = actor) =>
      f.call(who, path, method, body);
    const connectJira = async (projectKey: string) => {
      space = projectKey;
      const saved = await call("/integrations/jira", "PUT", {
        siteUrl: "http://127.0.0.1:" + address.port,
        email: "a@example.test",
        apiToken: "test-token",
        projectKey,
      });
      assert.equal(saved.status, 200, JSON.stringify(saved.data));
    };
    await connectJira("FW");
    const insert = async (kind: string, data: Record<string, unknown>) => {
      const id = randomUUID();
      await f.pool.query(
        "INSERT INTO lux_records(owner,kind,id,data) VALUES($1,$2,$3,$4)",
        [owner, kind, id, { id, ...data }],
      );
      return id;
    };
    const project = await insert("project", { name: "Website" });
    const finding = (projectId = project) =>
      insert("finding", {
        projectId,
        status: "confirmed",
        severity: "high",
        title: "Checkout",
        surface: "Checkout",
        expected: "Paid once",
        actual: "Paid twice",
        steps: "Pay",
        runId: randomUUID(),
        createdAt: new Date().toISOString(),
      });
    const base = "/projects/" + project + "/issue";
    let revision: string | null = null;
    const choose = async (
      tracker: "linear" | "jira",
      team: { id: string } = linear.team,
    ) => {
      const { data: options } = await call(
        "/issue-tracking/destinations?tracker=" + tracker,
      );
      const option =
        tracker === "jira"
          ? options[0]
          : options.find(
              ({ destination }: { destination: string }) =>
                destination === team.id,
            );
      const saved = await call(base + "-tracking", "PUT", {
        revision,
        tracker,
        destination: option.destination,
        connection: option.connection,
        mode: "manual",
      });
      assert.equal(saved.status, 200, JSON.stringify(saved.data));
      revision = saved.data.revision;
    };
    const file = async (findingId: string, who = actor, more = {}) => {
      const shown = await call(base + "-preview", "POST", { findingId }, who);
      if (shown.status !== 200) return shown;
      return call(
        base,
        "POST",
        { findingId, preview: shown.data.preview, ...more },
        who,
      );
    };

    await t.test(
      "existing shortcuts stay independent until a tracker is saved",
      async () => {
        const id = await finding();
        const path = "/findings/" + id;
        const first = await call(path + "/linear", "POST", {
          teamId: linear.team.id,
        });
        assert.equal(first.status, 201, JSON.stringify(first.data));
        const second = await call(path + "/jira", "POST", {});
        assert.equal(second.status, 200, JSON.stringify(second.data));
        assert.equal(second.data.key, "FW-12");
      },
    );
    for (const who of [member, leaving]) {
      const invite = await call("/findings/team/invites", "POST", {
        email: who + "@example.test",
        role: "member",
      });
      const joined = await call(
        "/findings/team/invites/accept",
        "POST",
        { token: new URL(invite.data.inviteUrl).searchParams.get("token") },
        who,
      );
      assert.equal(joined.status, 200, JSON.stringify(joined.data));
    }
    // Both requests time out before the project saves a tracker.
    const both = async () => {
      const id = await finding();
      linear.loseNextResponse();
      const teamId = linear.team.id;
      const first = await call(`/findings/${id}/linear`, "POST", { teamId });
      assert.equal(first.status, 409, JSON.stringify(first.data));
      outage = true;
      assert.equal(
        (await call(`/findings/${id}/jira`, "POST", {})).status,
        502,
      );
      outage = false;
      return id;
    };
    // Linear has the issue, but its text no longer names the finding.
    const hideIssue = () => {
      const issue = linear.created.at(-1)!;
      issue.description = "";
      return issue;
    };
    const inLinear = await both(),
      linearIssue = linear.created.at(-1)!;
    const inJira = await both();
    hideIssue();
    const underJira = await both();
    hideIssue();
    const withKey = await both();
    hideIssue();
    const nowhere = await both();
    hideIssue();
    const inBoth = await both(),
      bothIssue = linear.created.at(-1)!;
    const inBothUnderJira = await both();
    const counts = () => [linear.created.length, sent.length];
    Object.assign(linear.otherTeam, { private: true });
    await t.test(
      "a queue member finds an issue sent before the default team changed",
      async () => {
        const id = await finding(),
          path = "/findings/" + id + "/linear";
        const setTeam = async ({ id: teamId }: { id: string }) =>
          assert.equal(
            (await call(`/projects/${project}/linear`, "PUT", { teamId }))
              .status,
            200,
          );
        await setTeam(linear.team);
        linear.loseNextResponse();
        assert.equal((await call(path, "POST", {}, member)).status, 409);
        await setTeam(linear.otherTeam);
        const before = counts();
        const result = await call(path, "POST", {}, member);
        assert.equal(result.status, 201, JSON.stringify(result.data));
        assert.equal(result.data.id, linear.created.at(-1)!.id);
        assert.deepEqual(counts(), before);

        // Someone removed from the queue while Linear looks can't link.
        const late = await finding(),
          latePath = "/findings/" + late + "/linear";
        await setTeam(linear.team);
        linear.loseNextResponse();
        assert.equal((await call(latePath, "POST", {}, leaving)).status, 409);
        await setTeam(linear.otherTeam);
        const transport = globalThis.fetch;
        let removed = 0;
        globalThis.fetch = async (input, init) => {
          const request = new Request(input, init);
          if ((await request.clone().text()).includes("description")) {
            // Lux searches for two addresses at once.
            const { rowCount } = await f.pool.query(
              "DELETE FROM lux_finding_team_members WHERE owner=$1 AND user_id=$2",
              [owner, leaving],
            );
            removed += rowCount ?? 0;
          }
          return transport(request);
        };
        try {
          const refused = await call(latePath, "POST", {}, leaving);
          assert.equal(refused.status, 404, JSON.stringify(refused.data));
        } finally {
          globalThis.fetch = transport;
        }
        assert.equal(removed, 1);
        const links = await f.pool.query(
          "SELECT FROM lux_linear_links WHERE owner=$1 AND finding_id=$2",
          [owner, late],
        );
        assert.equal(links.rowCount, 0);
      },
    );
    await choose("linear");
    await t.test(
      "two unconfirmed requests are each checked in their own tracker",
      async () => {
        const before = counts();
        const linked = await file(inLinear);
        assert.equal(linked.status, 200, JSON.stringify(linked.data));
        assert.equal(linked.data.id, linearIssue.id);
        const none = await file(nowhere);
        assert.equal(none.status, 409);
        assert.match(none.data.error, /^Linear has not confirmed/);
        const source = async (findingId: string) =>
          (await call(base + "-preview", "POST", { findingId })).data.issue
            .sourceUrl;
        found = { key: "FW-41", href: await source(inJira) };
        const other = await file(inJira);
        assert.equal(other.status, 200, JSON.stringify(other.data));
        assert.equal(other.data.key, "FW-41");
        await choose("jira");
        found = { key: "FW-42", href: await source(underJira) };
        const jira = await file(underJira);
        assert.equal(jira.status, 200, JSON.stringify(jira.data));
        assert.equal(jira.data.key, "FW-42");
        found = undefined;
        const key = await file(withKey, actor, { jiraKey: "FW-43" });
        assert.equal(key.status, 200, JSON.stringify(key.data));
        assert.equal(key.data.key, "FW-43");
        const both = await file(nowhere);
        assert.equal(both.status, 409);
        assert.equal(
          both.data.error,
          "Jira has not confirmed this request. Check Jira and link the issue by key.",
        );
        assert.deepEqual(counts(), before);
        await choose("linear");
      },
    );
    await t.test(
      "one tracker's failure never links the other tracker's issue",
      async () => {
        const before = counts();
        const source = async (findingId: string) =>
          (await call(base + "-preview", "POST", { findingId })).data.issue
            .sourceUrl;
        const transport = globalThis.fetch;
        type Reply = (request: Request) => Response | Promise<Response>;
        const linearAnswers = (reply?: Reply) => {
          globalThis.fetch = async (input, init) => {
            const request = new Request(input, init);
            return reply && new URL(request.url).hostname === "api.linear.app"
              ? reply(request)
              : transport(request);
          };
        };
        const unlinked = async (id: string) => {
          const refused = await file(id);
          assert(refused.status >= 400, JSON.stringify(refused.data));
          const shown = await call(base + "-preview", "POST", {
            findingId: id,
          });
          assert.equal(shown.data.link, null);
          assert.equal(shown.data.pending, true);
          return refused;
        };
        const failures: Reply[] = [
          () => new Response("{}", { status: 503 }),
          () => new Response("{}", { status: 429 }),
          () => new Response("{}", { status: 401 }),
          () => Response.json({ errors: [{ message: "Not signed in" }] }),
          () => {
            throw new DOMException("Too slow", "TimeoutError");
          },
          // It finds the issue, but Lux can't read the answer.
          async (request) =>
            (await request.clone().text()).includes("description")
              ? Response.json({ data: { issues: { nodes: [{ id: "new" }] } } })
              : transport(request),
        ];
        try {
          // Jira has the issue and Linear, the project's tracker, fails.
          found = { key: "FW-51", href: await source(inBoth) };
          for (const reply of failures) {
            linearAnswers(reply);
            await unlinked(inBoth);
          }
          linearAnswers();
          // Linear has it and Jira fails.
          searchOutage = 503;
          await unlinked(inBoth);
          // Jira refuses to search the space its connection has left.
          await connectJira("OPS");
          for (const status of [400, 404]) {
            searchOutage = status;
            const refused = await unlinked(inBoth);
            assert.equal(refused.status, 409);
            assert.match(
              refused.data.error,
              /^Jira has not confirmed this request\./,
            );
          }
          searchOutage = 0;
          await connectJira("FW");
          // Agents still can't pick one of two unconfirmed requests.
          const { preview } = (
            await call(base + "-preview", "POST", { findingId: inBoth })
          ).data;
          await assert.rejects(
            runIssueAction(
              new PostgresStore(owner, f.pool),
              project,
              { findingId: inBoth, preview },
              async () => {},
            ),
            { status: 409 },
          );
          // Both answer, so the project's tracker wins.
          const linked = await file(inBoth);
          assert.equal(linked.status, 200, JSON.stringify(linked.data));
          assert.equal(linked.data.id, bothIssue.id);

          await choose("jira");
          found = { key: "FW-52", href: await source(inBothUnderJira) };
          searchOutage = 503;
          await unlinked(inBothUnderJira);
          searchOutage = 0;
          linearAnswers(failures[0]);
          await unlinked(inBothUnderJira);
          linearAnswers();
          const jira = await file(inBothUnderJira);
          assert.equal(jira.status, 200, JSON.stringify(jira.data));
          assert.equal(jira.data.key, "FW-52");
        } finally {
          globalThis.fetch = transport;
          searchOutage = 0;
          found = undefined;
        }
        assert.deepEqual(counts(), before);
        await choose("linear");
      },
    );
    await t.test(
      "a pending Linear issue is checked and linked after the team changes",
      async () => {
        const pend = async () => {
          const id = await finding();
          linear.loseNextResponse();
          assert.equal((await file(id)).status, 409);
          return [id, linear.created.at(-1)!] as const;
        };
        const [checked, checkedIssue] = await pend();
        const [byMember, memberIssue] = await pend();
        const [hidden, hiddenIssue] = await pend();
        hideIssue();
        const fresh = await finding();
        await choose("linear", linear.otherTeam);
        const before = counts();
        const store = new PostgresStore(owner, f.pool);
        const search = async (id: string, who = actor) =>
          (
            await call(
              `/findings/${id}/linear/search`,
              "POST",
              { query: "Lux finding" },
              who,
            )
          ).data.map((issue: { id: string }) => issue.id) as string[];

        // An agent keeps to the project's current team.
        const { preview } = (
          await call(base + "-preview", "POST", { findingId: checked })
        ).data;
        for (const more of [{}, { issueId: checkedIssue.id }])
          await assert.rejects(
            runIssueAction(
              store,
              project,
              { findingId: checked, preview, ...more },
              async () => {},
            ),
            { status: 403 },
          );
        const result = await file(checked);
        assert.equal(result.status, 200, JSON.stringify(result.data));
        assert.equal(result.data.id, checkedIssue.id);

        // A queue member can check, but can't browse the team the project left.
        const issueId = memberIssue.id;
        assert.equal((await file(byMember, member, { issueId })).status, 403);
        assert(!(await search(byMember, member)).includes(issueId));
        const shared = await file(byMember, member);
        assert.equal(shared.status, 200, JSON.stringify(shared.data));
        assert.equal(shared.data.id, issueId);

        assert.equal((await file(hidden)).status, 409);
        // The search never opens the old team. A person can name the issue.
        assert(!(await search(hidden)).includes(hiddenIssue.id));
        const linked = await file(hidden, actor, { issueId: hiddenIssue.id });
        assert.equal(linked.status, 200, JSON.stringify(linked.data));
        assert.equal(linked.data.id, hiddenIssue.id);

        // Without an unconfirmed request, the team the project left is closed.
        assert(!(await search(fresh)).includes(hiddenIssue.id));
        assert.equal(
          (await file(fresh, actor, { issueId: hiddenIssue.id })).status,
          403,
        );
        assert.deepEqual(counts(), before);
        await choose("linear");
      },
    );
    await t.test(
      "a queue member files in the tracker the owner chose",
      async () => {
        const id = await finding();
        const result = await file(id, member);
        assert.equal(result.status, 200, JSON.stringify(result.data));
        assert.equal(linear.created.at(-1)!.team.id, linear.team.id);
        assert.equal((await file(id, "user_outside")).status, 404);
        // Settings and project lists stay with the owner.
        assert.equal(
          (await call(base + "-tracking", "GET", undefined, member)).status,
          404,
        );
        const late = await finding();
        const created = linear.created.length;
        const shown = await call(
          base + "-preview",
          "POST",
          { findingId: late },
          member,
        );
        const transport = globalThis.fetch;
        globalThis.fetch = async (input, init) => {
          // Lose membership after the request starts and before it reserves.
          await f.pool.query(
            "DELETE FROM lux_finding_team_members WHERE owner=$1 AND user_id=$2",
            [owner, member],
          );
          return transport(input, init);
        };
        try {
          const refused = await call(
            base,
            "POST",
            { findingId: late, preview: shown.data.preview },
            member,
          );
          assert.equal(refused.status, 404, JSON.stringify(refused.data));
        } finally {
          globalThis.fetch = transport;
        }
        assert.equal(linear.created.length, created);
      },
    );
    const lost = await finding(),
      missing = await finding();
    linear.loseNextResponse();
    assert.equal((await file(lost)).status, 409);
    await f.pool.query(
      `INSERT INTO lux_linear_creations(owner,finding_id,workspace_id,team_id,state)
       SELECT owner,$2,workspace_id,$3,'uncertain' FROM lux_linear_connections WHERE owner=$1`,
      [owner, missing, linear.team.id],
    );
    await choose("jira");
    await t.test(
      "a pending Linear issue is found after moving to Jira",
      async () => {
        const created = linear.created.length,
          requests = sent.length;
        const result = await file(lost);
        assert.equal(result.status, 200, JSON.stringify(result.data));
        assert.equal(result.data.id, linear.created.at(-1)!.id);
        // An unconfirmed request is never repeated in either tracker.
        assert.equal((await file(missing)).status, 409);
        assert.equal(linear.created.length, created);
        assert.equal(sent.length, requests);
      },
    );
    const timedOut = await finding(),
      byKey = await finding();
    outage = true;
    assert.equal((await file(timedOut)).status, 502);
    assert.equal((await file(byKey)).status, 502);
    outage = false;
    const requests = sent.length;
    await t.test(
      "an original Jira key still links after the space changes",
      async () => {
        await connectJira("OPS");
        await choose("jira");
        assert.equal(
          (await file(byKey, actor, { jiraKey: "OPS-27" })).status,
          409,
        );
        const result = await file(byKey, actor, { jiraKey: "FW-27" });
        assert.equal(result.status, 200, JSON.stringify(result.data));
        assert.equal(result.data.key, "FW-27");
        assert.equal(sent.length, requests);
      },
    );
    await choose("linear");
    await t.test(
      "a pending Jira issue is found after moving to Linear",
      async () => {
        const created = linear.created.length;
        const waiting = await file(timedOut);
        assert.equal(waiting.status, 409);
        // This dialog has no place for a key.
        assert.equal(
          waiting.data.error,
          "Jira has not confirmed this request. Check again, or choose Jira in Issue tracking to link it by key.",
        );
        const shown = await call(base + "-preview", "POST", {
          findingId: timedOut,
        });
        found = { key: "FW-31", href: shown.data.issue.sourceUrl };
        const result = await file(timedOut);
        assert.equal(result.status, 200, JSON.stringify(result.data));
        assert.equal(result.data.key, "FW-31");
        assert.equal(sent.length, requests);
        assert.equal(linear.created.length, created);
      },
    );
  },
);
