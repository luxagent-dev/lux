import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import test from "node:test";
import { enterpriseFixture } from "./enterprise-fixture.ts";
import { installLinearFixture } from "./linear-fixture.ts";
import { seal } from "../src/secrets.ts";
import { deliverProjectIssues } from "../src/issue-dispatch.ts";

test(
  "one project destination and future confirmations only",
  { skip: !process.env.LUX_TEST_DATABASE_URL },
  async (t) => {
    const f = await enterpriseFixture("issue-tracking");
    t.after(() => f.close());
    process.env.LUX_RUNTIME = "local";
    const admin = "user_owner",
      member = "user_operator",
      viewer = "user_viewer";
    const workspace = (
      await f.call(admin, "/workspaces", "POST", { name: "Fieldwork" })
    ).data.owner;
    assert(workspace);
    for (const [who, role] of [
      [member, "operator"],
      [viewer, "viewer"],
    ] as const) {
      const invite = await f.call(
        admin,
        "/workspace/invitations",
        "POST",
        { email: who + "@example.test", role },
        workspace,
      );
      assert.equal(
        (
          await f.call(who, "/workspace/invitations/accept", "POST", {
            token: invite.data.token,
          })
        ).status,
        200,
      );
    }
    const owner = workspace;
    const linear = await installLinearFixture({ owner, pool: f.pool });
    t.after(linear.restore);
    let publicSpace = true;
    let probeStatus = 403;
    let outage = false;
    let attempts = 0;
    const sent: any[] = [];
    const server = createServer(async (req, res) => {
      let body = "";
      for await (const chunk of req) body += chunk;
      res.setHeader("content-type", "application/json");
      if (req.url === "/rest/api/3/project/FW") {
        if (!req.headers.authorization && !publicSpace)
          res.statusCode = probeStatus;
        return res.end(
          JSON.stringify({
            key: "FW",
            name: "Fieldwork",
            issueTypes: [{ id: "1", name: "Bug", subtask: false }],
          }),
        );
      }
      if (req.url === "/rest/api/3/issue/FW-27?fields=project")
        return res.end(
          JSON.stringify({ key: "FW-27", fields: { project: { key: "FW" } } }),
        );
      if (req.url === "/rest/api/3/issue") {
        attempts++;
        if (outage) {
          res.statusCode = 503;
          return res.end("{}");
        }
        sent.push(JSON.parse(body).fields);
        return res.end(JSON.stringify({ key: "FW-12" }));
      }
      res.statusCode = 404;
      res.end("{}");
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    t.after(() => {
      server.close();
    });
    const address = server.address();
    assert(address && typeof address !== "string");
    const call = (path: string, method = "GET", body?: unknown, user = admin) =>
      f.call(user, path, method, body, workspace);
    const connect = () =>
      call("/integrations/jira", "PUT", {
        siteUrl: "http://127.0.0.1:" + address.port,
        email: "a@example.test",
        apiToken: "test-token",
        projectKey: "FW",
      });
    assert.equal((await connect()).status, 200);
    const insert = async (kind: string, data: Record<string, unknown>) => {
      const id = randomUUID();
      await f.pool.query(
        "INSERT INTO lux_records(owner,kind,id,data) VALUES($1,$2,$3,$4)",
        [owner, kind, id, { id, ...data }],
      );
      return id;
    };
    const id = await insert("project", { name: "Checkout" }),
      other = await insert("project", {
        name: "Mobile",
        origin: "https://github.com/Fieldwork/Mobile",
        privateRepository: {},
      });
    const finding = (data: Record<string, unknown> = {}) =>
      insert("finding", {
        projectId: id,
        status: "confirmed",
        severity: "high",
        title: "private@example.test",
        note: "secret note",
        actual: "restricted body",
        runId: randomUUID(),
        createdAt: new Date().toISOString(),
        ...data,
      });
    const base = "/projects/" + id + "/issue",
      settings = base + "-tracking";
    const options = async (tracker: string) =>
      (await call("/issue-tracking/destinations?tracker=" + tracker)).data[0];
    const save = (route: any, user = admin) =>
      call(settings, "PUT", route, user);
    const preview = (findingId: string, user = member) =>
      call(base + "-preview", "POST", { findingId }, user);
    const old = await finding(),
      wrong = await finding({ projectId: other });
    const fixed = await finding();
    await insert("run", {
      fixCheck: { findingId: fixed },
      state: "completed",
      fixResult: { status: "fixed" },
      createdAt: new Date().toISOString(),
    });
    await t.test(
      "completed fix checks override the stored finding",
      async () => {
        assert.equal((await preview(fixed)).status, 409);
        assert.equal((await call(settings)).data.volume.all, 1);
      },
    );
    const start = await call(settings);
    assert.equal(start.data.route.mode, "manual");
    assert.equal(start.data.route.tracker, "lux");
    const team = await options("linear"),
      jira = await options("jira");
    const route = (d: any, revision: string | null, mode = "manual") => ({
      revision,
      tracker: d.tracker,
      connection: d.connection,
      destination: d.destination,
      mode,
    });
    assert.equal((await save(route(team, null), member)).status, 403);
    assert.equal(
      (await save({ ...route(team, null), destination: linear.otherTeam.id }))
        .status,
      409,
    );
    assert.equal((await save(route(jira, null))).status, 409);
    publicSpace = false;
    const saved = await save(route(team, null, "high"));
    assert.equal(saved.status, 200, JSON.stringify(saved.data));
    assert.equal((await save(route(team, null))).status, 409);
    assert.equal((await preview(wrong)).status, 404);
    assert.equal((await f.call(admin, settings)).status, 404);
    const before = await preview(old);
    assert.equal(before.status, 200, JSON.stringify(before.data));
    assert.doesNotMatch(
      JSON.stringify(before.data),
      /private@|secret note|restricted body/,
    );
    assert.equal(await deliverProjectIssues(1, f.pool), 0);
    await finding({ severity: "low" });
    const attemptedAt = Date.now();
    const hosted = await finding({
      status: "suspected",
      impact: "Charge",
      suggestedFix: "Remember the request",
      evidenceIds: [randomUUID()],
      verificationAutoAttemptedAt: new Date(attemptedAt).toISOString(),
    });
    assert.equal((await preview(hosted)).status, 200);
    const metrics = (await call(settings)).data;
    await t.test("volume excludes fixed findings", () =>
      assert.equal(metrics.volume.high, 1),
    );
    assert(metrics.findings.some((row: { id: string }) => row.id === hosted));
    await finding({ duplicateOf: old });
    await finding({ regressionOf: old });
    assert.equal(await deliverProjectIssues(1, f.pool), 0);
    const fresh = await finding({ status: "candidate" });
    await f.pool.query(
      `UPDATE lux_records SET data=data||'{"status":"confirmed"}'::jsonb WHERE id=$1`,
      [fresh],
    );
    assert.equal(await deliverProjectIssues(1, f.pool), 1);
    assert.equal(linear.created.length, 1);
    assert.equal(
      linear.created[0]!.description,
      (await preview(fresh)).data.issue.body,
    );
    assert.equal(await deliverProjectIssues(1, f.pool), 0);
    // The older GitHub shortcut would skip the project's own rules.
    for (const method of ["GET", "POST"])
      assert.equal(
        (await call(`/findings/${old}/github-issue`, method)).status,
        409,
      );
    const action = { findingId: old, preview: before.data.preview };
    assert.equal((await call(base, "POST", action, viewer)).status, 403);
    assert.equal(
      (
        await call(
          base,
          "POST",
          { ...action, issueId: linear.privateIssue.id },
          member,
        )
      ).status,
      403,
    );
    const create = () => call(base, "POST", action, member);
    const exportsFor = async (exportRoles: string[]) => {
      const current = (await call("/workspace/policy")).data;
      const changed = await call("/workspace/policy", "PUT", {
        expectedRevision: current.revision,
        exportRoles,
      });
      assert.equal(changed.status, 200, JSON.stringify(changed.data));
    };
    await exportsFor([]);
    assert.equal((await create()).status, 403);
    const blocked = await finding();
    await deliverProjectIssues(1, f.pool);
    assert.equal((await preview(blocked)).data.delivery, "skipped");
    assert.equal(linear.created.length, 1);
    await exportsFor(["admin", "operator", "viewer"]);
    const results = await Promise.all([create(), create()]);
    assert(
      results.some((r) => r.status === 200),
      JSON.stringify(results.map((r) => r.data)),
    );
    assert.equal((await create()).status, 200);
    assert.equal(linear.created.length, 2);
    const lost = await finding();
    linear.loseNextResponse();
    const retry = {
      findingId: lost,
      preview: (await preview(lost)).data.preview,
    };
    assert.equal((await call(base, "POST", retry)).status, 409);
    // Linear archived it before the retry. A deleted one is archived too, but
    // it is no longer there to link.
    const archived = linear.created.at(-1)!;
    archived.archivedAt = new Date().toISOString();
    archived.trashed = true;
    assert.equal((await call(base, "POST", retry)).status, 409);
    archived.trashed = false;
    const relinked = await call(base, "POST", retry);
    assert.equal(relinked.status, 200);
    assert.equal(relinked.data.id, archived.id);
    assert.equal(linear.created.length, 3);
    // Drain the job whose manual retry already recovered its link.
    assert.equal(await deliverProjectIssues(1, f.pool), 1);
    assert.equal(linear.created.length, 3);
    // Hosted reports need a successful, independent reproduction before automatic filing.
    const reproduce = (
      findingId: string,
      status: string,
      uncertainWrite = false,
      createdAt = attemptedAt - 1000,
    ) =>
      insert("run", {
        nativeCheck: { findingId },
        state: "completed",
        fixResult: { status },
        uncertainWrite,
        createdAt: new Date(createdAt).toISOString(),
      });
    await reproduce(hosted, "still_failing", false, attemptedAt + 1);
    assert.equal(await deliverProjectIssues(1, f.pool), 0);
    await reproduce(hosted, "still_failing", true);
    assert.equal(await deliverProjectIssues(1, f.pool), 0);
    await reproduce(hosted, "still_failing");
    assert.equal((await preview(hosted)).data.delivery, "pending");
    const transport = globalThis.fetch;
    try {
      globalThis.fetch = async () => new Response("", { status: 503 });
      assert.equal(await deliverProjectIssues(1, f.pool), 1);
    } finally {
      globalThis.fetch = transport;
    }
    assert.equal((await preview(hosted)).data.delivery, "pending");
    assert.equal(await deliverProjectIssues(1, f.pool), 0);
    await f.pool.query(
      "UPDATE lux_issue_deliveries SET due=now() WHERE finding_id=$1",
      [hosted],
    );
    assert.equal(await deliverProjectIssues(1, f.pool), 1);
    assert.equal((await preview(hosted)).data.delivery, "linked");
    assert.equal(linear.created.length, 4);
    await t.test("a Linear refresh outage waits before retrying", async () => {
      const expired = await finding();
      const previous = process.env.LINEAR_CLIENT_ID;
      process.env.LINEAR_CLIENT_ID = "test-client";
      await f.pool.query(
        "UPDATE lux_linear_connections SET expires_at=now() WHERE owner=$1",
        [owner],
      );
      let refreshes = 0;
      try {
        globalThis.fetch = async (input, init) => {
          assert.equal(
            new Request(input, init).url,
            "https://api.linear.app/oauth/token",
          );
          refreshes++;
          return new Response("", { status: 503 });
        };
        await deliverProjectIssues(1, f.pool);
        assert.equal(refreshes, 1);
        assert.equal((await preview(expired)).data.delivery, "pending");
        await f.pool.query(
          "UPDATE lux_issue_deliveries SET due=now() WHERE finding_id=$1",
          [expired],
        );
        globalThis.fetch = async () => {
          throw new DOMException("Timed out", "TimeoutError");
        };
        await deliverProjectIssues(1, f.pool);
        assert.equal((await preview(expired)).data.delivery, "pending");
      } finally {
        globalThis.fetch = transport;
        if (previous === undefined) delete process.env.LINEAR_CLIENT_ID;
        else process.env.LINEAR_CLIENT_ID = previous;
        await f.pool.query(
          "UPDATE lux_linear_connections SET expires_at=now()+interval '1 day' WHERE owner=$1",
          [owner],
        );
      }
      assert.equal(linear.created.length, 4);
    });
    await t.test("an issue stays linked when its finding closes", async () => {
      const closing = await finding({ severity: "low" });
      const body = {
        findingId: closing,
        preview: (await preview(closing)).data.preview,
      };
      globalThis.fetch = async (input, init) => {
        const response = await transport(input, init);
        if (linear.created.length === 5)
          await f.pool.query(
            `UPDATE lux_records SET data=data||'{"closeReason":"fixed"}'::jsonb WHERE id=$1`,
            [closing],
          );
        return response;
      };
      let result;
      try {
        result = await call(base, "POST", body, member);
      } finally {
        globalThis.fetch = transport;
      }
      assert.equal(result.status, 200, JSON.stringify(result.data));
      assert.equal(linear.created.length, 5);
      const links = await f.pool.query(
        "SELECT issue_id FROM lux_linear_links WHERE finding_id=$1",
        [closing],
      );
      assert.equal(links.rows[0]?.issue_id, linear.created[4]!.id);
    });
    const next = await save(route(jira, saved.data.revision, "all"));
    assert.equal(next.status, 200);
    await deliverProjectIssues(1, f.pool);
    assert.equal((await preview(old)).data.link.tracker, "linear");
    assert.equal((await create()).status, 409);
    assert.equal(
      (await call("/findings/" + old + "/jira", "POST", {})).status,
      409,
    );
    assert.equal(sent.length, 0);
    const low = await finding({ severity: "low" });
    const sample = (await preview(low)).data.issue;
    assert.equal(sent.length, 0);
    await deliverProjectIssues(1, f.pool);
    assert.equal(sent.length, 1);
    assert.equal(sent[0].summary, sample.title);
    assert.deepEqual(sent[0].labels, [sample.jira.label]);
    assert.equal(sent[0].issuetype.id, sample.jira.issueTypeId);
    assert.equal(
      sent[0].description.content[1].content[0].marks[0].attrs.href,
      sample.sourceUrl,
    );
    assert.equal(sent[0].description.content[0].content[0].text, sample.body);
    assert.doesNotMatch(
      JSON.stringify(sent),
      /private@|secret note|restricted body/,
    );
    for (const status of [429, 503])
      await t.test("Jira privacy check waits after " + status, async () => {
        const waiting = await finding();
        probeStatus = status;
        try {
          await deliverProjectIssues(1, f.pool);
          assert.equal((await preview(waiting)).data.delivery, "pending");
          assert.equal(attempts, 1);
        } finally {
          probeStatus = 403;
        }
      });
    const unknown = await finding();
    outage = true;
    assert.equal(await deliverProjectIssues(1, f.pool), 1);
    outage = false;
    const unresolved = (await preview(unknown)).data;
    assert.equal(unresolved.delivery, "failed");
    assert.equal(unresolved.pending, true);
    assert.equal(await deliverProjectIssues(1, f.pool), 0);
    const recover = (jiraKey: string, user = member) =>
      call(
        base,
        "POST",
        { findingId: unknown, preview: unresolved.preview, jiraKey },
        user,
      );
    assert.equal((await recover("FW-27", viewer)).status, 403);
    assert.equal((await recover("OTHER-27")).status, 409);
    assert.equal((await recover("FW-27")).data.key, "FW-27");
    assert.equal((await preview(unknown)).data.link.key, "FW-27");
    assert.equal(attempts, 2);
    await finding();
    publicSpace = true;
    await deliverProjectIssues(1, f.pool);
    assert.equal(sent.length, 1);
    await finding();
    await connect();
    await deliverProjectIssues(1, f.pool);
    assert.equal((await call(settings)).data.route.active, false);
    // A draft is only a URL. Recheck repository visibility before returning it.
    await f.pool.query(
      "INSERT INTO lux_github_installations(owner,installation_id,account_login,github_user_id,access_box) VALUES($1,5,'fieldwork',7,$2)",
      [owner, seal("offline", owner + ":5:github:access")],
    );
    let isPrivate = true,
      reads = 0;
    const original = globalThis.fetch;
    globalThis.fetch = async (input, init) => {
      const request = new Request(input, init);
      assert.equal(request.method, "GET");
      assert.equal(
        new URL(request.url).pathname,
        "/user/installations/5/repositories",
      );
      reads++;
      return Response.json({
        total_count: 3,
        repositories: [
          { full_name: "fieldwork/public", id: 1, private: false },
          { full_name: "fieldwork/checkout", id: 2, private: isPrivate },
          { full_name: "fieldwork/mobile", id: 3, private: true },
        ],
      });
    };
    try {
      const repo = await options("github");
      assert.equal(repo.destination, "2");
      await t.test(
        "a private project can only save its own GitHub repository",
        async () => {
          const path = "/projects/" + other + "/issue-tracking";
          const mobile = await call(
            path,
            "PUT",
            route({ ...repo, destination: "3" }, null),
          );
          assert.equal(mobile.status, 200);
          assert.equal(mobile.data.label, "fieldwork/mobile");
          const rejected = await call(
            path,
            "PUT",
            route(repo, mobile.data.revision),
          );
          assert.equal(rejected.status, 409);
          assert.equal(
            rejected.data.error,
            "Choose this project's private repository for GitHub drafts.",
          );
          assert.deepEqual((await call(path)).data.route, mobile.data);
        },
      );
      assert.equal(
        (await save(route(repo, next.data.revision, "all"))).status,
        400,
      );
      const manual = await save(route(repo, next.data.revision));
      assert.equal(manual.status, 200);
      const gitFinding = await finding();
      const beforeReads = reads;
      const gitPreview = await preview(gitFinding);
      assert.equal(reads, beforeReads);
      assert.equal(await deliverProjectIssues(1, f.pool), 0);
      const draft = () =>
        call(
          base,
          "POST",
          { findingId: gitFinding, preview: gitPreview.data.preview },
          member,
        );
      const url = new URL((await draft()).data.draft);
      assert.equal(url.pathname, "/fieldwork/checkout/issues/new");
      assert.equal(url.searchParams.get("body"), gitPreview.data.issue.body);
      await t.test(
        "a private finding can only be drafted in its source repository",
        async () => {
          const source = async (repo: string, restricted: boolean) => {
            await f.pool.query(
              "UPDATE lux_records SET data=data||$3::jsonb WHERE owner=$1 AND kind='project' AND id=$2",
              [
                owner,
                id,
                {
                  origin: "https://github.com/" + repo,
                  privateRepository: restricted ? {} : null,
                },
              ],
            );
          };
          await source("fieldwork/mobile", true);
          const denied = await draft();
          assert.equal(denied.status, 409);
          assert.match(denied.data.error, /only go to that repository/);
          await source("Fieldwork/Checkout", true);
          assert.equal((await draft()).status, 200);
          await source("fieldwork/mobile", false);
          const restricted = await finding({
            sourceCode: [{ path: "checkout.ts" }],
          });
          const snapshot = await preview(restricted);
          assert.equal(snapshot.status, 200);
          assert.equal(
            (
              await call(
                base,
                "POST",
                { findingId: restricted, preview: snapshot.data.preview },
                member,
              )
            ).status,
            409,
          );
          assert.equal((await draft()).status, 200);
        },
      );
      isPrivate = false;
      assert.equal((await draft()).status, 409);
      const lux = await save(
        route(
          { tracker: "lux", connection: "", destination: "" },
          manual.data.revision,
        ),
      );
      assert.equal(lux.status, 200);
      assert.equal((await draft()).status, 409);
      assert.equal((await preview(old)).data.link.tracker, "linear");
    } finally {
      globalThis.fetch = original;
    }
    assert.equal(sent.length, 1);
  },
);
