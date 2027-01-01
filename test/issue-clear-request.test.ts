// Failures: a request is cleared by someone who may not file, after a check that
// proves nothing, or although the tracker has the issue; clearing touches the
// other tracker's request or a newer one; a check or automatic filing that was
// under way sends the finding again; nobody can tell who cleared it.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import test, { type TestContext } from "node:test";
import { enterpriseFixture } from "./enterprise-fixture.ts";
import { installLinearFixture } from "./linear-fixture.ts";
import { deliverProjectIssues } from "../src/issue-dispatch.ts";
import { previewIssue, runIssueAction } from "../src/issue-tracking.ts";
import { PostgresStore } from "../src/postgres.ts";

test(
  "an unconfirmed request is cleared once, by people who may file",
  { skip: !process.env.LUX_TEST_DATABASE_URL },
  async (t) => {
    const f = await enterpriseFixture("issue-clear-request");
    t.after(() => f.close());
    process.env.LUX_RUNTIME = "local";
    for (const kind of ["personal", "company"] as const)
      await t.test(kind, (t) => journey(t, f, kind === "company"));
  },
);

async function journey(
  t: TestContext,
  f: Awaited<ReturnType<typeof enterpriseFixture>>,
  company: boolean,
) {
  const admin = "user_owner",
    filer = "user_filer",
    viewer = "user_viewer",
    outsider = "user_outsider";
  const workspace: string | undefined = company
    ? (await f.call(admin, "/workspaces", "POST", { name: "Fieldwork" })).data
        .owner
    : undefined;
  const owner = workspace ?? "clerk:" + admin;
  const store = new PostgresStore(owner, f.pool);
  const call = (path: string, method = "GET", body?: unknown, who = admin) =>
    f.call(who, path, method, body, workspace);
  for (const [who, role] of company
    ? [
        [filer, "operator"],
        [viewer, "viewer"],
      ]
    : [[filer, "member"]]) {
    const team = company ? "/workspace/invitations" : "/findings/team/invites";
    const email = who + "@example.test";
    const { data } = await call(team, "POST", { email, role });
    const token =
      data.token ?? new URL(data.inviteUrl).searchParams.get("token");
    const joined = await f.call(who!, team + "/accept", "POST", { token });
    assert.equal(joined.status, 200, JSON.stringify(joined.data));
  }
  const linear = await installLinearFixture({ owner, pool: f.pool });
  t.after(linear.restore);

  const jira = { searches: 200, sends: 503, sent: 0, href: "" };
  const server = createServer((req, res) => {
    const reply = (value: unknown, status = 200) => {
      res.setHeader("content-type", "application/json");
      res.statusCode = status;
      res.end(JSON.stringify(value));
    };
    if (req.url === "/rest/api/3/project/FW")
      return req.headers.authorization
        ? reply({
            key: "FW",
            name: "Fieldwork",
            issueTypes: [{ id: "1", name: "Bug", subtask: false }],
          })
        : reply({}, 403);
    if (req.url === "/rest/api/3/issue/FW-7?fields=project")
      return reply({ key: "FW-7", fields: { project: { key: "FW" } } });
    if (req.url === "/rest/api/3/search/jql") {
      const mark = { type: "link", attrs: { href: jira.href } };
      const description = { content: [{ content: [{ marks: [mark] }] }] };
      return reply(
        {
          isLast: true,
          issues: jira.href ? [{ key: "FW-7", fields: { description } }] : [],
        },
        jira.searches,
      );
    }
    if (req.url === "/rest/api/3/issue") {
      jira.sent++;
      return reply({ key: "FW-20" }, jira.sends);
    }
    reply({}, 404);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const address = server.address();
  assert(address && typeof address !== "string");
  const connected = await call("/integrations/jira", "PUT", {
    siteUrl: "http://127.0.0.1:" + address.port,
    email: "a@example.test",
    apiToken: "test-token",
    projectKey: "FW",
  });
  assert.equal(connected.status, 200, JSON.stringify(connected.data));

  const insert = async (type: string, data: Record<string, unknown>) => {
    const id = randomUUID();
    await f.pool.query(
      "INSERT INTO lux_records(owner,kind,id,data) VALUES($1,$2,$3,$4)",
      [owner, type, id, { id, ...data }],
    );
    return id;
  };
  const project = await insert("project", { name: "Shop" });
  const finding = () =>
    insert("finding", {
      projectId: project,
      status: "confirmed",
      severity: "high",
      title: "Checkout",
      runId: randomUUID(),
      createdAt: new Date().toISOString(),
    });
  const base = `/projects/${project}/issue`;
  let revision: string | null = null;
  const choose = async (tracker: "linear" | "jira", mode = "manual") => {
    const [option] = (
      await call("/issue-tracking/destinations?tracker=" + tracker)
    ).data;
    const saved = await call(base + "-tracking", "PUT", {
      revision,
      tracker,
      destination: option.destination,
      connection: option.connection,
      mode,
    });
    assert.equal(saved.status, 200, JSON.stringify(saved.data));
    revision = saved.data.revision;
  };
  const shown = async (findingId: string) =>
    (await call(base + "-preview", "POST", { findingId })).data;
  const act = async (findingId: string, who = admin, more = {}) => {
    const { preview } = await shown(findingId);
    return call(base, "POST", { findingId, preview, ...more }, who);
  };
  const clear = (
    findingId: string,
    who = admin,
    tracker: "linear" | "jira" = "linear",
  ) => act(findingId, who, { clear: tracker });
  const age = (findingId: string) =>
    Promise.all(
      ["linear", "jira"].map((tracker) =>
        f.pool.query(
          `UPDATE lux_${tracker}_creations SET created_at=created_at-interval '2 minutes' WHERE finding_id=$1`,
          [findingId],
        ),
      ),
    );
  const requests = async (findingId: string) =>
    (
      await f.pool.query(
        `SELECT 'linear' AS tracker FROM lux_linear_creations WHERE finding_id=$1
             UNION ALL SELECT 'jira' FROM lux_jira_creations WHERE finding_id=$1`,
        [findingId],
      )
    ).rows.map(({ tracker }) => tracker);
  const delivery = async (findingId: string) =>
    (
      await f.pool.query(
        "SELECT state FROM lux_issue_deliveries WHERE finding_id=$1",
        [findingId],
      )
    ).rows[0]?.state;
  const records = async (findingId: string) =>
    (
      await f.pool.query(
        "SELECT actor_user_id AS actor,from_value AS tracker FROM lux_finding_activity WHERE finding_id=$1 AND kind='issue_request_cleared' AND created_at>now()-interval '1 minute'",
        [findingId],
      )
    ).rows;
  // Sent to Linear, which loses the answer and has no such issue.
  const lose = async (findingId: string) => {
    linear.loseNextResponse();
    assert.equal((await act(findingId)).status, 409);
    const issue = linear.created.at(-1)!;
    const { description } = issue;
    issue.description = "";
    return () => (issue.description = description);
  };
  const pend = async () => {
    const id = await finding();
    const reveal = await lose(id);
    await age(id);
    return { id, reveal };
  };
  const fixtureFetch = globalThis.fetch;
  const isSearch = async (request: Request, last = false) => {
    if (new URL(request.url).hostname !== "api.linear.app") return false;
    const { variables } = await request.clone().json();
    const { description, team } = variables?.filter ?? {};
    return !!description && (!last || !!team.id.neq);
  };
  // Holds the next search for a sent issue until it is released. The last one
  // before a clear looks in the other teams.
  const holdSearch = (last = false) => {
    let arrive!: () => void, go!: () => void;
    const reached = new Promise<void>((resolve) => (arrive = resolve)),
      released = new Promise<void>((resolve) => (go = resolve));
    let held = false;
    globalThis.fetch = async (input, init) => {
      const request = new Request(input, init);
      if (!held && (await isSearch(request, last))) {
        held = true;
        const answer = await fixtureFetch(request);
        arrive();
        await released;
        return answer;
      }
      return fixtureFetch(request);
    };
    return {
      reached,
      release: () => {
        globalThis.fetch = fixtureFetch;
        go();
      },
    };
  };
  await choose("linear");

  await t.test("only a certain answer offers it", async () => {
    const { id } = await pend();
    const fresh = await finding();
    await lose(fresh);
    // The request may still be on its way, or missing from the search.
    const early = await act(fresh);
    assert.equal(early.status, 409);
    assert.equal(early.data.clear, undefined);
    assert.equal((await clear(fresh)).status, 409);
    assert.deepEqual(await requests(fresh), ["linear"]);

    const failures = [
      () => new Response("{}", { status: 503 }),
      () => new Response("{}", { status: 429 }),
      () => new Response("{}", { status: 401 }),
      () => Response.json({ errors: [{ message: "Not signed in" }] }),
      () => Response.json({ data: { issues: { nodes: [{ id: "new" }] } } }),
      () => {
        throw new DOMException("Too slow", "TimeoutError");
      },
    ];
    for (const fail of failures) {
      globalThis.fetch = async (input, init) => {
        const request = new Request(input, init);
        return (await isSearch(request)) ? fail() : fixtureFetch(request);
      };
      for (const attempt of [await act(id), await clear(id)]) {
        assert(attempt.status >= 400, JSON.stringify(attempt.data));
        assert.equal(attempt.data.clear, undefined);
      }
    }
    globalThis.fetch = fixtureFetch;
    assert.deepEqual(await requests(id), ["linear"]);
    assert.deepEqual(await records(id), []);
    const checked = await act(id);
    assert.equal(checked.status, 409);
    assert.equal(checked.data.clear, "linear");
  });

  await t.test("people who may file can clear, nobody else", async () => {
    const { id } = await pend();
    for (const who of company ? [viewer, outsider] : [outsider]) {
      const refused = await clear(id, who);
      assert([403, 404].includes(refused.status), who);
    }
    const access = {
      owner: "clerk:" + admin,
      id: randomUUID(),
      scopes: ["read", "write", "credentials"],
      kind: "token" as const,
    };
    await f.pool.query(
      "INSERT INTO lux_customer_tokens(id,owner,name,scopes,token_hash,expires_at) VALUES($1,$2,'Codex',$3,$1::uuid::text,now()+interval '1 day')",
      [access.id, access.owner, access.scopes],
    );
    const { preview } = await shown(id);
    const input = { findingId: id, preview, clear: "linear" };
    const agent = await f.call(admin, base, "POST", input, workspace, access);
    assert([400, 403].includes(agent.status), JSON.stringify(agent.data));
    // Even with access to this project.
    await assert.rejects(
      runIssueAction(store, project, input, async () => {}),
      { status: 403 },
    );
    assert.deepEqual(await requests(id), ["linear"]);

    const sent = linear.created.length;
    for (const who of [admin, filer]) {
      const { id } = await pend();
      const before = linear.created.length;
      const done = await clear(id, who);
      assert.equal(done.status, 200, JSON.stringify(done.data));
      assert.deepEqual(done.data, { cleared: "linear" });
      assert.equal(linear.created.length, before);
      assert.deepEqual(await requests(id), []);
      assert.deepEqual(await records(id), [{ actor: who, tracker: "linear" }]);
      const audit = await f.pool.query(
        "SELECT actor FROM lux_workspace_audit WHERE action='issue.request_cleared' AND resource_id=$1",
        [id],
      );
      assert.deepEqual(audit.rows, company ? [{ actor: "clerk:" + who }] : []);
      // It is like a finding that was never filed.
      const now = await shown(id);
      assert.deepEqual([now.pending, now.link], [false, null]);
      assert.equal((await act(id, who)).status, 200);
      assert.equal(linear.created.length, before + 1);
    }
    assert.equal(linear.created.length, sent + 4);
  });
  if (company)
    await t.test("the export policy covers it", async () => {
      const { id } = await pend();
      const { revision } = (await call("/workspace/policy")).data;
      const saved = await call("/workspace/policy", "PUT", {
        expectedRevision: revision,
        exportRoles: ["admin"],
      });
      assert.equal(saved.status, 200, JSON.stringify(saved.data));
      assert.equal((await clear(id, filer)).status, 403);
      assert.deepEqual(await requests(id), ["linear"]);
      await call("/workspace/policy", "PUT", {
        expectedRevision: saved.data.revision,
        exportRoles: ["admin", "operator"],
      });
      assert.equal((await clear(id, filer)).status, 200);
    });

  await t.test("an issue found just before is linked instead", async () => {
    const { id, reveal } = await pend();
    assert.equal((await act(id)).data.clear, "linear");
    reveal();
    const linked = await clear(id);
    assert.equal(linked.status, 200, JSON.stringify(linked.data));
    assert.equal(linked.data.id, linear.created.at(-1)!.id);
    assert.equal((await shown(id)).link.tracker, "linear");
    assert.deepEqual(await records(id), []);
    assert.equal((await clear(id)).status, 200, "the link stays");
    assert.equal((await shown(id)).link.tracker, "linear");
  });

  await t.test("an issue that was moved or archived still exists", async () => {
    const { id, reveal } = await pend();
    const issue = linear.created.at(-1)!;
    const teamId = issue.team.id;
    reveal();
    issue.team = { id: linear.otherTeam.id };
    for (const archivedAt of [undefined, new Date().toISOString()]) {
      issue.archivedAt = archivedAt;
      if (!archivedAt) delete issue.archivedAt;
      for (const attempt of [await act(id), await clear(id)]) {
        assert.equal(attempt.status, 409);
        assert.deepEqual(Object.keys(attempt.data), ["error"]);
        assert(!JSON.stringify(attempt.data).includes(issue.identifier));
      }
    }
    assert.deepEqual(await requests(id), ["linear"]);
    assert.deepEqual(await records(id), []);

    // A deleted issue is gone, wherever it was.
    issue.trashed = true;
    assert.equal((await act(id)).data.clear, "linear");
    issue.team = { id: teamId };
    assert.equal((await act(id)).data.clear, "linear");
    issue.trashed = false;
    const linked = await clear(id);
    assert.equal(linked.status, 200, JSON.stringify(linked.data));
    assert.equal(linked.data.id, issue.id);
  });

  await t.test("only the named one of two requests goes", async () => {
    const both = async () => {
      const { id } = await pend();
      await f.pool.query(
        `INSERT INTO lux_jira_creations(owner,finding_id,site_url,project_key,state,created_at)
             SELECT owner,$2,site_url,project_key,'uncertain',now()-interval '2 minutes' FROM lux_jira_connections WHERE owner=$1`,
        [owner, id],
      );
      return id;
    };
    const id = await both(),
      other = await both();
    jira.searches = 503;
    for (const tracker of ["linear", "jira"] as const)
      assert((await clear(id, admin, tracker)).status >= 400);
    jira.searches = 200;
    assert.deepEqual((await requests(id)).sort(), ["jira", "linear"]);
    assert.equal((await act(id)).data.clear, "linear");
    assert.equal((await clear(id)).status, 200);
    assert.deepEqual(await requests(id), ["jira"]);
    assert.equal((await shown(id)).pending, true);
    assert.equal((await clear(id)).status, 409);
    // The other one still blocks a second issue.
    const checked = await act(id);
    assert.equal(checked.data.clear, "jira");
    assert.equal((await clear(id, admin, "jira")).status, 200);
    assert.deepEqual(await requests(id), []);

    await choose("jira");
    assert.equal((await act(other)).data.clear, "jira");
    assert.equal((await clear(other, admin, "jira")).status, 200);
    assert.deepEqual(await requests(other), ["linear"]);
    const { issue } = await shown(other);
    assert(issue.sourceUrl);
    await choose("linear");
  });

  await t.test("a Jira request clears like a Linear one", async () => {
    await choose("jira");
    const id = await finding();
    assert.equal((await act(id)).status, 502);
    await age(id);
    const sent = jira.sent;
    for (const status of [503, 429, 401, 400, 404]) {
      jira.searches = status;
      for (const attempt of [await act(id), await clear(id, admin, "jira")]) {
        assert(attempt.status >= 400);
        assert.equal(attempt.data.clear, undefined);
      }
    }
    jira.searches = 200;
    const found = await finding();
    assert.equal((await act(found)).status, 502);
    await age(found);
    jira.href = (await shown(found)).issue.sourceUrl;
    const linked = await clear(found, admin, "jira");
    assert.equal(linked.data.key, "FW-7", JSON.stringify(linked.data));
    jira.href = "";
    assert.equal((await act(id)).data.clear, "jira");
    assert.equal((await clear(id, admin, "jira")).status, 200);
    assert.deepEqual(await requests(id), []);
    assert.equal(jira.sent, sent + 1);

    // An agent's check that began before the clear sends nothing either.
    const late = await finding();
    assert.equal((await act(late)).status, 502);
    await age(late);
    const { preview } = await previewIssue(store, project, late);
    let cleared = 0;
    const checking = runIssueAction(
      store,
      project,
      { findingId: late, preview },
      async () => {
        if (!cleared++)
          assert.equal((await clear(late, admin, "jira")).status, 200);
      },
    );
    await assert.rejects(checking, { status: 409 });
    assert.deepEqual(await requests(late), []);
    assert.equal(jira.sent, sent + 2);
    await choose("linear");
  });

  await t.test("two people at once, or a slow check", async () => {
    const { id } = await pend();
    const results = await Promise.all([clear(id), clear(id, filer)]);
    assert.deepEqual(results.map(({ status }) => status).sort(), [200, 409]);
    assert.equal((await records(id)).length, 1);

    const sent = linear.created.length + 1;
    const agentCheck = async (findingId: string) => {
      const { preview } = await previewIssue(store, project, findingId);
      const input = { findingId, preview };
      return runIssueAction(store, project, input, async () => {});
    };
    // A check that began before the clear never becomes a new issue.
    const slow = (await pend()).id;
    for (const check of [act, agentCheck]) {
      if (check === agentCheck) {
        await lose(slow);
        await age(slow);
      }
      const count = linear.created.length;
      const hold = holdSearch();
      const checking = check(slow).catch((error) => error);
      await hold.reached;
      assert.equal((await clear(slow)).status, 200);
      hold.release();
      assert.equal((await checking).status, 409);
      assert.equal(linear.created.length, count);
      assert.deepEqual(await requests(slow), []);
    }
    assert.equal(linear.created.length, sent + 1);

    // A check that found the issue still links it after the clear.
    const { id: seen, reveal } = await pend();
    const issue = linear.created.at(-1)!;
    const hidden = issue.description;
    reveal();
    const hold = holdSearch();
    const checking = act(seen);
    await hold.reached;
    issue.description = hidden;
    assert.equal((await clear(seen)).status, 200);
    hold.release();
    assert.equal((await checking).status, 200);
    assert.equal((await shown(seen)).link.key, issue.identifier);
  });

  await t.test("a clear never removes a newer request", async () => {
    const { id } = await pend();
    const hold = holdSearch();
    const late = clear(id);
    await hold.reached;
    assert.equal((await clear(id, filer)).status, 200);
    await lose(id);
    await age(id);
    const count = linear.created.length;
    hold.release();
    assert.equal((await late).status, 409);
    assert.deepEqual(await requests(id), ["linear"]);
    assert.equal((await records(id)).length, 1);

    // Or a link that was saved in the meantime.
    const next = holdSearch(true);
    const last = clear(id);
    await next.reached;
    const issueId = linear.existing.id;
    assert.equal((await act(id, filer, { issueId })).status, 200);
    next.release();
    const kept = await last;
    assert.equal(kept.status, 200);
    assert.equal(kept.data.key, linear.existing.identifier);
    assert.equal((await records(id)).length, 1);
    assert.equal((await shown(id)).link.key, linear.existing.identifier);
    assert.equal(linear.created.length, count);
  });

  await t.test("automatic filing leaves it alone", async () => {
    await choose("linear", "all");
    // Filed automatically, and Linear lost the answer.
    const id = await finding();
    linear.loseNextResponse();
    assert.equal(await deliverProjectIssues(1, f.pool), 1);
    linear.created.at(-1)!.description = "";
    assert.equal(await delivery(id), "failed");
    await age(id);
    const count = linear.created.length;
    assert.equal((await clear(id)).status, 200);
    assert.equal(await delivery(id), "cleared");

    // Still queued when a person's own request was cleared.
    const queued = await finding();
    await lose(queued);
    await age(queued);
    assert.equal((await clear(queued)).status, 200);

    // Under way while it was cleared, from before or after the request.
    const due = (findingId: string) =>
      f.pool.query(
        "UPDATE lux_issue_deliveries SET due=now() WHERE finding_id=$1",
        [findingId],
      );
    for (const requestedFirst of [true, false]) {
      const busy = await finding();
      if (requestedFirst) {
        await lose(busy);
        await age(busy);
      }
      await due(busy);
      const hold = holdSearch();
      const delivering = deliverProjectIssues(1, f.pool);
      await hold.reached;
      if (!requestedFirst) {
        await lose(busy);
        await age(busy);
      }
      const before = linear.created.length;
      assert.equal((await clear(busy)).status, 200);
      hold.release();
      await delivering;
      assert.equal(linear.created.length, before);
      assert.equal(await delivery(busy), "cleared");
      assert.deepEqual(await requests(busy), []);
    }
    await f.pool.query("UPDATE lux_issue_deliveries SET due=now()");
    assert.equal(await deliverProjectIssues(1, f.pool), 0);
    assert.equal(linear.created.length, count + 3);

    // One that automatic filing never had: a later confirmation is no news.
    await choose("linear", "manual");
    const manual = (await pend()).id;
    assert.equal((await clear(manual)).status, 200);
    await choose("linear", "all");
    await f.pool.query(
      `UPDATE lux_records SET data=data||'{"status":"candidate"}' WHERE id=$1`,
      [manual],
    );
    await f.pool.query(
      `UPDATE lux_records SET data=data||'{"status":"confirmed"}' WHERE id=$1`,
      [manual],
    );
    assert.equal(await deliverProjectIssues(1, f.pool), 0);
    assert.equal(await delivery(manual), "cleared");
    // A person can still file it.
    assert.equal((await act(manual)).status, 200);
  });

  await t.test("access and settings are checked again at the end", async () => {
    await choose("linear", "manual");
    const during = async (change: () => Promise<unknown>, who: string) => {
      const { id } = await pend();
      const hold = holdSearch(true);
      const clearing = clear(id, who);
      await hold.reached;
      await change();
      hold.release();
      const { status } = await clearing;
      assert.deepEqual(await requests(id), ["linear"]);
      assert.deepEqual(await records(id), []);
      assert.notEqual(await delivery(id), "cleared");
      return status;
    };
    const resave = async () => {
      await choose("jira");
      await choose("linear");
    };
    assert.equal(await during(resave, admin), 409);
    const remove = async () => {
      const { rowCount } = await f.pool.query(
        company
          ? "UPDATE lux_workspace_members SET revoked_at=now() WHERE owner=$1 AND actor='clerk:'||$2"
          : "DELETE FROM lux_finding_team_members WHERE owner=$1 AND user_id=$2",
        [owner, filer],
      );
      assert.equal(rowCount, 1);
    };
    assert([403, 404].includes(await during(remove, filer)));
  });
}
