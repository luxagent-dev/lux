import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import {
  sharedLogPath,
  sharedFindingPath,
  sharedViewPath,
  pageAddress,
  takeConnectionRestart,
  pagePath,
  withoutPageTitle,
} from "../src/page-address.ts";
for (const [page, route] of Object.entries({
  "": "findings",
  findings: "findings",
  search: "search",
  agents: "agents",
  runs: "runs",
  usage: "usage",
  checks: "checks",
  "settings/automatic-fixes": "workspace/automatic-fixes",
  "settings/code-checks": "workspace/code-checks",
  "settings/review-merge": "workspace/review-merge",
  "settings/verification": "workspace/verification",
  "settings/triggers": "workspace/triggers",
  "settings/fix-preferences": "workspace/fix-preferences",
  "settings/notifications": "workspace/notifications",
  "settings/profile": "workspace/profile",
  "settings/connections": "workspace/connections",
  "settings/agent-access": "workspace/agent-access",
  "settings/api-tokens": "workspace/api-tokens",
  "settings/provider-keys": "workspace/provider-keys",
  "settings/credentials": "workspace/credentials",
  "settings/activity": "workspace/activity",
  "settings/usage": "workspace/usage",
  "settings/members": "workspace/members",
  reviews: "/reviews",
  "reviews/acme/store": "/reviews/acme/store",
  "review/acme/store/42": "/reviews/acme/store/pull/42",
  "project/3/storefront": "project",
  "agent/7/checkout": "agent",
  "run/214": "run",
  "run/214/logs": "logs",
  "check/58": "check",
  "finding/NOR-12/bank-check": "finding",
})) {
  test("workspace page /" + page, () => {
    const parsed = pageAddress("/northwind" + (page ? "/" + page : ""))!;
    assert.equal(parsed.route, route);
    const title = page.split("/")[2];
    if (page)
      assert.equal(
        pagePath(
          parsed.workspace,
          route,
          parsed.query,
          parsed.record && { ...parsed.record, title },
        ),
        "/northwind/" + page,
      );
  });
}
test("copied finding links never include a private title", () => {
  assert.equal(
    sharedFindingPath("/northwind/finding/NOR-12/private-words", "", "old-id"),
    "/northwind/finding/NOR-12",
  );
  assert.equal(
    sharedFindingPath(
      "/northwind/finding/NOR-12/private-words",
      "#finding/next-id",
      "next-id",
    ),
    "/#finding/next-id",
  );
  assert.equal(
    sharedFindingPath(
      "/northwind/project/1/private-words",
      "#finding/old-id",
      "old-id",
    ),
    "/#finding/old-id",
  );
});

test("filter defaults and sign-in destinations", () => {
  assert.equal(
    pagePath(
      "northwind",
      "findings",
      new URLSearchParams(
        "workspaceOwner=private&sort=default&createdPeriod=all&timeZone=UTC&snooze=active&feedStatus=needs_review&severity=high",
      ),
    ),
    "/northwind/findings?severity=high",
  );
  assert.equal(
    withoutPageTitle("/northwind/finding/NOR-12/bank-check?mode=light"),
    "/northwind/finding/NOR-12?mode=light",
  );
  assert.equal(
    pageAddress("/new-workspace/invite")?.route,
    "new-workspace/invite",
  );
  for (const path of [
    "//evil",
    "/bad./runs",
    "/northwind/run/0",
    "/northwind/agent/2147483648",
    "/northwind/check/1/extra",
    "/northwind/finding/10",
    "/northwind/review/a/b/0",
  ])
    assert.equal(pageAddress(path), undefined);
});

test(
  "open only a member's numbered pages, including former names and old links",
  { skip: !process.env.LUX_TEST_DATABASE_URL },
  async () => {
    const { enterpriseFixture } = await import("./enterprise-fixture.ts");
    const { openPage, oldPageWorkspace } = await import("../src/open-page.ts");
    const f = await enterpriseFixture("page-address");
    try {
      const actor = "user_owner_page",
        member = "user_reader_page";
      const identity = (personId: string) => ({
        personId,
        owner: "clerk:" + personId,
      });
      const owner = (
        await f.call(actor, "/workspaces", "POST", { name: "Northwind" })
      ).data.owner;
      const download =
        "/workspace/audit/export?direction=backward&limit=100&workspace=" +
        encodeURIComponent(owner);
      const events = await f.call(actor, download);
      assert.equal(events.status, 200);
      assert.equal(
        events.response.headers.get("content-type"),
        "application/x-ndjson",
      );
      assert.equal(
        (await f.call(actor, download + "&extra=invalid")).status,
        400,
      );
      const invite = await f.call(
        actor,
        "/workspace/invitations",
        "POST",
        { email: member + "@example.test", role: "viewer" },
        owner,
      );
      assert.equal(
        (
          await f.call(member, "/workspace/invitations/accept", "POST", {
            token: invite.data.token,
          })
        ).status,
        200,
      );
      await f.pool.query(
        "INSERT INTO lux_workspace_sso(owner,organization_id,connection_id,revision,required_since) VALUES($1,'org_fixture','ent_fixture',gen_random_uuid(),now())",
        [owner],
      );
      const restricted = pageAddress("/northwind/findings")!;
      await assert.rejects(openPage(identity(member), restricted), {
        owner,
        status: 403,
        message: /SSO/,
      });
      assert.equal(
        await openPage(identity("user_absent"), restricted),
        undefined,
      );
      await f.pool.query("DELETE FROM lux_workspace_sso WHERE owner=$1", [
        owner,
      ]);
      const { integrationRequest, connectionDestination } =
        await import("../src/integration-workspace.ts");
      const { withWorkspaceRequest } =
        await import("../src/workspace-request.ts");
      const { seal } = await import("../src/secrets.ts");
      for (const [provider, name, context] of [
        ["github", "lux_github_install", "github-install-state"],
        ["linear", "lux_linear_oauth", "linear-oauth-state"],
        ["notifications/slack", "lux_chat_slack_oauth", "chat-oauth-state"],
        ["notifications/discord", "lux_chat_discord_oauth", "chat-oauth-state"],
      ] as const) {
        const state = crypto.randomUUID();
        const signed = seal(
          JSON.stringify({ owner, state, expires: Date.now() + 60000 }),
          context,
        );
        for (const step of provider === "github"
          ? ["start", "setup", "callback"]
          : ["start", "callback"]) {
          const target = new URL(
            "/api/integrations/" + provider + "/" + step,
            "https://lux.example",
          );
          if (step === "start") target.searchParams.set("workspace", owner);
          else target.searchParams.set("state", state);
          const request = integrationRequest(
            new Request(target, {
              headers: { cookie: "lux_workspace=" + identity(actor).owner },
            }),
            (key) => (key === name ? signed : undefined),
          );
          const selected = (user: string) =>
            withWorkspaceRequest(
              request,
              identity(user).owner,
              undefined,
              async (ctx) => ctx.owner,
            );
          assert.equal(await selected(actor), owner);
          await assert.rejects(selected(member), { status: 403 });
          await assert.rejects(selected("user_absent"), { status: 403 });
        }
      }
      for (const name of ["reviews", "checks", "agents"]) {
        const target = connectionDestination(
          new URL("https://lux.example/#" + name),
          "northwind",
        );
        assert.equal(target.href, "https://lux.example/northwind/" + name);
      }
      for (const provider of ["github", "linear"]) {
        const query = "?" + provider + "=restart";
        const page = await openPage(
          identity(actor),
          pageAddress("/northwind/agents", query)!,
        );
        assert.equal(page?.path, "/northwind/agents" + query);
        assert.equal(page?.address, "#agents");
      }
      const id = crypto.randomUUID();
      await f.pool.query(
        "INSERT INTO lux_records(owner,kind,id,data) VALUES($1,'project',$2,$3)",
        [owner, id, { id, name: "My Shop" }],
      );
      const path = pageAddress("/northwind/project/1/outdated")!;
      const opened = await openPage(identity(member), path);
      assert.equal(opened?.path, "/northwind/project/1/my-shop");
      assert.ok(opened.address.includes(id));
      assert.equal(
        await oldPageWorkspace(
          identity(member),
          "project",
          id,
          identity(member).owner,
        ),
        "northwind",
      );
      const outsider = identity("user_not_here");
      const shared = identity("user_queue").owner;
      await f.pool.query(
        "INSERT INTO lux_finding_team_members(owner,user_id,email,role) VALUES($1,$2,'reader@example.test','member')",
        [shared, member],
      );
      const queues = (await f.call(member, "/findings/workspaces")).data;
      const queue = queues.find(
        (item: { owner: string }) => item.owner === shared,
      );
      assert.match(queue.slug, /^personal-[a-f0-9]+$/);
      const list = pageAddress("/" + queue.slug + "/findings")!;
      const sharedList = await openPage(identity(member), list);
      assert.equal(sharedList?.owner, identity(member).owner);
      assert.equal(sharedList?.queue, shared);
      assert.equal(await openPage(outsider, list), undefined);
      assert.equal(
        await openPage(
          identity(member),
          pageAddress("/" + queue.slug + "/runs")!,
        ),
        undefined,
      );
      assert.equal(await openPage(outsider, path), undefined);
      assert.equal(
        await openPage(outsider, pageAddress("/missing/project/1")!),
        undefined,
      );
      assert.equal(
        await oldPageWorkspace(outsider, "project", id, outsider.owner),
        undefined,
      );
      assert.equal(
        await openPage(identity(member), pageAddress("/northwind/project/2")!),
        undefined,
      );
      const run = crypto.randomUUID();
      const agent = crypto.randomUUID();
      const finding = crypto.randomUUID();
      await f.pool.query(
        "INSERT INTO lux_records(owner,kind,id,data) VALUES ($1,'agent',$2,$3),($1,'run',$4,'{}'),($1,'finding',$5,$6)",
        [
          owner,
          agent,
          { name: "Checkout" },
          run,
          finding,
          { title: "Lost order" },
        ],
      );
      for (const [kind, key, record, expected] of [
        ["agent", "1", agent, "/northwind/agent/1/checkout"],
        ["run", "1", run, "/northwind/run/1"],
        ["finding", "NOR-1", finding, "/northwind/finding/NOR-1/lost-order"],
      ] as const) {
        const page = pageAddress("/northwind/" + kind + "/" + key)!;
        const current = await openPage(identity(member), page);
        assert.equal(current?.path, expected);
        assert.equal(current.address, "#" + kind + "/" + record);
        assert.equal(await openPage(outsider, page), undefined);
        assert.equal(
          await oldPageWorkspace(outsider, kind, record, owner),
          undefined,
        );
        assert.equal(
          (
            await openPage(
              identity(member),
              { ...page, record: { kind, key: record } },
              "id",
            )
          )?.path,
          expected,
        );
      }
      const logs = await openPage(
        identity(member),
        pageAddress("/northwind/run/1/logs", "finding=NOR-1&record=event")!,
      );
      assert.equal(
        logs?.address,
        "#logs/" + run + "?finding=" + finding + "&record=event",
      );
      assert.equal(
        logs.path,
        "/northwind/run/1/logs?finding=NOR-1&record=event",
      );
      const { messageLinks } = await import("../src/message-links.ts");
      const { PostgresStore } = await import("../src/postgres.ts");
      const store = new PostgresStore(owner);
      const sent = await messageLinks("", "slack", store, [
        agent,
        run,
        finding,
      ]);
      await f.pool.query(
        "UPDATE lux_workspaces SET name='Meadow' WHERE owner=$1",
        [owner],
      );
      assert.equal(
        (await openPage(identity(member), path))?.path,
        "/meadow/project/1/my-shop",
      );
      const current = await messageLinks("", "slack", store, [
        agent,
        run,
        finding,
      ]);
      for (const [kind, record, key] of [
        ["agent", agent, "1"],
        ["run", run, "1"],
        ["finding", finding, "NOR-1"],
      ] as const) {
        const link = sent.url(kind, record);
        assert.equal(link, `/northwind/${kind}/${key}`);
        assert.equal(current.url(kind, record), `/meadow/${kind}/${key}`);
        assert.ok(current.paths(kind, record).includes(link));
        assert.equal(
          (await openPage(identity(member), pageAddress(link)!))?.address,
          "#" + kind + "/" + record,
        );
      }
      await f.pool.query(
        "DELETE FROM lux_page_numbers WHERE owner=$1 AND kind='run' AND id=$2",
        [owner, run],
      );
      const fallback = await messageLinks("", "slack", store, [run, finding]);
      assert.equal(fallback.url("run", run), "/#run/" + run);
      assert.equal(fallback.url("finding", finding), "/meadow/finding/NOR-1");
      assert.equal(
        await oldPageWorkspace(
          identity(member),
          "run",
          run,
          identity(member).owner,
        ),
        "meadow",
      );
      assert.match(
        (await openPage(identity(member), pageAddress("/personal/findings")!))!
          .path,
        /^\/personal-[a-f0-9]+\/findings$/,
      );
      await f.pool.query(
        "UPDATE lux_workspace_members SET role='billing' WHERE owner=$1 AND actor=$2",
        [owner, identity(member).owner],
      );
      for (const target of [path, pageAddress("/meadow/project/2")!])
        await assert.rejects(openPage(identity(member), target), {
          status: 403,
        });
      await f.pool.query(
        "UPDATE lux_workspace_members SET revoked_at=now() WHERE owner=$1 AND actor=$2",
        [owner, identity(member).owner],
      );
      assert.equal(await openPage(identity(member), path), undefined);
      assert.equal(
        await oldPageWorkspace(identity(member), "project", id, owner),
        undefined,
      );
    } finally {
      await f.close();
    }
  },
);

test("a GitHub retry remembers its source once without changing the saved address", () => {
  for (const [from, source] of [
    ["agent", "fixes"],
    ["finding", "fixes"],
    ["agents", "investigation"],
    [undefined, "github"],
  ] as const) {
    const query = new URLSearchParams("mode=dark&github=restart");
    if (from) query.set("restartFrom", from);
    assert.equal(takeConnectionRestart(query), source);
    assert.equal(query.toString(), "mode=dark");
    assert.equal(takeConnectionRestart(query), undefined);
  }
});

test("removing a connection result keeps the Agents page and its filters", async (t) => {
  const { installPage, dashboardAddress, knownPath } =
    await import("../web/address.ts");
  t.after(() => {
    Reflect.deleteProperty(globalThis, "location");
  });
  for (const [provider, result] of [
    ["github", "restart"],
    ["linear", "restart"],
    ["github", "restart-repositories"],
    ["github", "connected"],
    ["github", "fixes"],
    ["linear", "connected"],
    ["linear", "cancelled"],
    ["linear", "failed"],
    ["github", "repositories"],
    ["github", "cancelled"],
    ["github", "failed"],
  ] as const) {
    const url = new URL(
      "https://lux.example/northwind/agents?mode=dark&sort=name",
    );
    url.searchParams.set(provider, result);
    const record =
      result === "fixes"
        ? "fixProjectId"
        : provider === "github"
          ? "agentId"
          : "findingId";
    if (result === "connected" || result === "fixes")
      url.searchParams.set(record, crypto.randomUUID());
    Object.assign(globalThis, { location: url });
    const remove = installPage({
      path: url.pathname + url.search,
      requested: url.pathname,
      slug: "northwind",
      owner: "workspace",
      address: "#agents?sort=name",
    });
    url.searchParams.delete(provider);
    url.searchParams.delete(record);
    assert.equal(dashboardAddress(), "#agents?sort=name");
    url.searchParams.delete("sort");
    assert.equal(knownPath(), false);
    remove();
  }
});

test("messages leave titles out and recognize an earlier workspace name and run link", async () => {
  const { messageLinks, mentionsRun } = await import("../src/message-links.ts");
  const { safeAuthRedirect } = await import("../app/auth-redirect.ts");
  const run = crypto.randomUUID(),
    finding = crypto.randomUUID();
  const rows = [
    { kind: "run", id: run, key: "12" },
    { kind: "finding", id: finding, key: "NOR-4" },
    { kind: "agent", id: crypto.randomUUID(), key: "7" },
    { kind: "project", id: crypto.randomUUID(), key: "3" },
    { kind: "check", id: crypto.randomUUID(), key: "5" },
  ] as const;
  const store = {
    owner: "one",
    query: async (sql: string) => ({
      rows: sql.includes("lux_page_numbers")
        ? rows
        : [{ slug: "meadow", former: ["northwind"] }],
    }),
  };
  const origin = "https://lux.example/";
  const records =
    store as unknown as import("../src/postgres.ts").PostgresStore;
  const github = await messageLinks(origin, "github");
  assert.equal(github.url("finding", finding), origin + "#finding/" + finding);
  assert.equal(github.url("check", run), origin + "#check/" + run);
  for (const destination of [
    "email",
    "slack",
    "discord",
    "linear",
    "jira",
    "webhook",
    "cli",
    "export",
  ] as const) {
    const links = await messageLinks(origin, destination, records, [
      run,
      finding,
    ]);
    assert.equal(
      links.url("finding", finding),
      origin + "meadow/finding/NOR-4",
    );
    assert.equal(links.url("run", run), origin + "meadow/run/12");
  }
  const links = await messageLinks(
    origin,
    "slack",
    records,
    rows.map((row) => row.id),
  );
  for (const { kind, id, key } of rows) {
    for (const path of links.paths(kind, id)) {
      assert.equal(safeAuthRedirect(path), path);
      if (path.startsWith("/#")) assert.equal(path, `/#${kind}/${id}`);
      else {
        const page = pageAddress(path)!;
        assert.deepEqual(page.record, { kind, key });
        assert.equal(
          pagePath(page.workspace, page.route, page.query, page.record),
          path,
        );
      }
    }
  }
  const paths = links.paths("run", run);
  for (const link of ["/meadow/run/12", "/northwind/run/12", "/#run/" + run])
    assert.ok(mentionsRun("<https://lux.example" + link + "|Running>", paths));
  assert.equal(mentionsRun("/meadow/run/123", paths), false);
  assert.equal(mentionsRun("/meadow/run/123 and /meadow/run/12", paths), true);
});
test("changing the theme keeps the open review and restoring the path finds it again", async (t) => {
  const { installPage, dashboardAddress, knownPath } =
    await import("../web/address.ts");
  const path = "/northwind/review/acme/store/42";
  const address = "/reviews/acme/store/pull/42";
  const url = new URL(path, "https://example.test");
  Object.assign(globalThis, { location: url });
  const remove = installPage({
    path,
    requested: path,
    slug: "northwind",
    owner: "workspace",
    address,
  });
  t.after(() => {
    remove();
    Reflect.deleteProperty(globalThis, "location");
  });
  assert.equal(dashboardAddress(), address);
  url.searchParams.set("mode", "dark");
  assert.equal(knownPath(), true);
  assert.equal(dashboardAddress(), address);
  url.pathname = "/northwind/runs";
  assert.equal(knownPath(), false);
  url.pathname = path;
  assert.equal(dashboardAddress(), address);
});

test("a copied log record keeps the finding code and drops any previous page title", () => {
  const old = "#logs/old?finding=id&record=event";
  assert.equal(
    sharedLogPath(
      new URL("https://lux.example/northwind/run/4?mode=dark"),
      "#logs/old?record=event",
      "event",
    ),
    "/northwind/run/4/logs?record=event",
  );
  assert.equal(
    sharedLogPath(
      new URL(
        "https://lux.example/northwind/run/4/logs?finding=NOR-12&record=first&mode=dark",
      ),
      old,
      "event",
    ),
    "/northwind/run/4/logs?finding=NOR-12&record=event",
  );
  assert.equal(
    sharedLogPath(
      new URL(
        "https://lux.example/northwind/finding/NOR-12/private-words" + old,
      ),
      old,
      "event",
    ),
    "/" + old,
  );
});

test("list and log addresses drop redirect_url like record pages do", () => {
  assert.equal(
    withoutPageTitle("/northwind/findings?redirect_url=%2Fruns"),
    "/northwind/findings",
  );
  assert.equal(
    withoutPageTitle(
      "/northwind/run/1/logs?finding=NOR-1&redirect_url=%2Fruns",
    ),
    "/northwind/run/1/logs?finding=NOR-1",
  );
});

test("every sign-in handoff leaves the private title behind", async () => {
  const { safeAuthRedirect, authUrl, sessionEndedUrl } =
    await import("../app/auth-redirect.ts");
  for (const item of ["finding/NOR-12", "agent/8", "project/42"]) {
    const link = "/northwind/" + item;
    const titled = link + "/private-words?mode=dark";
    const expected = link + "?mode=dark";
    const nested =
      titled + "&redirect_url=" + encodeURIComponent(titled) + "#" + titled;
    assert.equal(safeAuthRedirect(nested), expected);
    assert.equal(authUrl("/sign-in", nested), authUrl("/sign-in", expected));
    assert.equal(safeAuthRedirect(titled), expected);
    for (const url of [
      authUrl("/sign-up", titled),
      authUrl("/sso/start", titled),
      sessionEndedUrl(titled),
    ])
      assert.equal(
        new URL(url, "https://lux.example").searchParams.get("redirect_url"),
        expected,
      );
  }
});

async function followLinks(t: TestContext, path: string) {
  const { clearPagePaths } = await import("../web/address.ts");
  const { followPagePaths } = await import("../web/page-paths.ts");
  const here = new URL(path, "https://lux.example");
  const events = new EventTarget();
  class BrowserHistory {
    replaceState(_state: unknown, _title: string, url: string) {
      here.href = new URL(url, here).href;
    }
  }
  const mocks = {
    location: here,
    window: events,
    HashChangeEvent: Event,
    History: BrowserHistory,
    history: new BrowserHistory(),
  };
  Object.assign(globalThis, mocks);
  t.after(() => {
    stop?.();
    clearPagePaths();
    for (const key of Object.keys(mocks))
      Reflect.deleteProperty(globalThis, key);
  });
  const current = "test";
  const stop = followPagePaths(
    {
      current,
      actor: current,
      workspaces: [
        {
          owner: current,
          name: "Northwind",
          personal: false,
          role: "viewer",
          slug: "northwind",
          formerSlugs: [],
        },
      ],
    },
    async () => undefined,
    async () => {
      throw Error("Unexpected request");
    },
  );

  return { here, events };
}

test("Back from a words-only link keeps all findings selected", async (t) => {
  const { dashboardAddress } = await import("../web/address.ts");
  const all = "/northwind/findings?snooze=all";
  const { here, events } = await followLinks(t, all);
  events.dispatchEvent(new Event("popstate"));
  here.hash = "#findings?search=coffee";
  events.dispatchEvent(new Event("hashchange"));
  assert.equal(here.href, here.origin + all + "#?search=coffee");
  here.hash = "";
  events.dispatchEvent(new Event("popstate"));
  assert.equal(dashboardAddress(), "#findings?snooze=all");

  here.hash = "#findings";
  events.dispatchEvent(new Event("hashchange"));
  assert.equal(dashboardAddress(), "#findings");
  here.hash = "#findings?severity=high&search=coffee";
  events.dispatchEvent(new Event("hashchange"));
  here.hash = "";
  events.dispatchEvent(new Event("popstate"));
  assert.equal(dashboardAddress(), "#findings?severity=high");
});

test("theme links open the readable page while callback addresses stay intact", async (t) => {
  const { here, events } = await followLinks(t, "/?mode=dark#runs");
  assert.equal(here.href, "https://lux.example/northwind/runs?mode=dark");
  here.href = "https://lux.example/";
  events.dispatchEvent(new Event("popstate"));
  assert.equal(here.pathname, "/northwind/findings");
  here.href = "https://lux.example/#home";
  events.dispatchEvent(new Event("hashchange"));
  assert.equal(here.href, "https://lux.example/northwind");
  here.href = "https://lux.example/#workspace";
  events.dispatchEvent(new Event("hashchange"));
  assert.equal(here.href, "https://lux.example/northwind/settings/general");
  here.href = "https://lux.example/?billing=return#usage";
  events.dispatchEvent(new Event("hashchange"));
  assert.equal(here.href, "https://lux.example/?billing=return#usage");
});

test("copy the latest filters without the project title or workspace ID", () => {
  const old = "#findings?workspaceOwner=internal&projectId=id&severity=high";
  const page = new URL(
    "https://lux.example/northwind/project/3/secret-name?severity=low",
  );
  assert.equal(
    sharedViewPath(page, "#findings?projectId=id", old),
    "/northwind/project/3?severity=high",
  );
  assert.equal(
    sharedViewPath(page, "#findings?projectId=other", old),
    "/" + old,
  );
  assert.equal(
    sharedViewPath(
      new URL("https://lux.example/northwind/findings"),
      "#findings",
      "#findings?workspaceOwner=internal&severity=low",
    ),
    "/northwind/findings?severity=low",
  );
  page.hash = old;
  assert.equal(sharedViewPath(page, old, old), "/" + old);
});

test("a finding opened by address never inherits a different queue in the same tab", async (t) => {
  const { installPage } = await import("../web/address.ts");
  const { savedFindingView } = await import("../web/finding-view-memory.ts");
  const path = "/northwind/finding/NOR-1";
  const location = new URL(path, "https://lux.example");
  const saved = {
    hash: "#findings?workspaceOwner=other",
    page: 2,
    top: 0,
    ids: ["a"],
    start: 50,
    total: 51,
  };
  Object.assign(globalThis, {
    location,
    sessionStorage: { getItem: () => JSON.stringify(saved) },
  });
  const remove = installPage({
    path,
    requested: path,
    owner: "personal",
    queue: "shared",
    slug: "northwind",
    address: "#finding/a",
  });
  t.after(() => {
    remove();
    Reflect.deleteProperty(globalThis, "location");
    Reflect.deleteProperty(globalThis, "sessionStorage");
  });
  assert.equal(savedFindingView(), undefined);
  saved.hash = "#findings?workspaceOwner=shared";
  assert.equal(savedFindingView()?.page, 2);
});

test("the public home anchor stays public and the signed-in app opens Findings", async () => {
  const { isWorkspaceHash, routeFromHash } = await import("../web/model.ts");
  for (const hash of ["#home", "#feed", "#findings"]) {
    assert.equal(isWorkspaceHash(hash), hash !== "#home");
    assert.deepEqual(routeFromHash(hash), { name: "findings" });
  }
  assert.equal(isWorkspaceHash("#pricing"), false);
});

test("the workspace route leaves public pages and sign-in alone", async () => {
  const { workspaceRewrite } = await import("../src/page-address.ts");
  const { readdir, readFile } = await import("node:fs/promises");
  const app = new URL("../app/", import.meta.url);
  const source = await readFile(new URL("public-links.tsx", app), "utf8");
  const pages = source.match(/publicPages = \{([^}]*)\}/)?.[1];
  assert.ok(pages);
  for (const path of [
    ...[...pages.matchAll(/^\s*"?([\w-]+)"?:/gm)].map(
      (match) => "/" + match[1],
    ),
    ...(await readdir(new URL("(public)/", app))).map((name) => "/" + name),
    "/",
    "/pricing",
    "/search",
    "/privacy",
    "/terms",
    "/support",
    "/sign-in",
    "/sign-up",
    "/demo",
    "/admin",
    "/reviews",
    "/reviews/acme/store",
    "/guides",
    "/api/health",
    "/oauth/authorize",
    "/mcp",
  ])
    assert.equal(workspaceRewrite(path), undefined, path);
  for (const path of [
    "/northwind",
    "/results/findings",
    "/northwind/project/3/shop",
    "/northwind/run/214/logs",
    "/personal/findings",
    "/new-workspace",
  ])
    assert.equal(workspaceRewrite(path), "/dashboard" + path);
});

test("a direct download or connection uses the open tab, even with another workspace saved", async (t) => {
  const { workspaceApi, bindWorkspace, openWorkspace } =
    await import("../web/workspace-api.ts");
  Object.assign(globalThis, {
    document: { cookie: "lux_workspace=workspace:saved" },
  });
  t.after(() => Reflect.deleteProperty(globalThis, "document"));
  for (const owner of ["workspace:company", "clerk:personal"]) {
    const clear = bindWorkspace(owner);
    try {
      assert.equal(openWorkspace(), owner);
      for (const path of [
        "/api/findings/1/report",
        "/api/evidence/1/screenshot",
        "/api/evidence/1",
        "/api/runs/1/trace",
        "/api/runs/1/export",
        "/api/runs/1/diagnostics",
        "/api/integrations/github/start?returnTo=reviews",
        "/api/integrations/linear/start",
        "/api/integrations/notifications/slack/start",
        "/api/reviews/media?src=a%23b",
      ]) {
        const url = new URL(workspaceApi(path), "https://lux.example");
        assert.equal(url.searchParams.get("workspace"), owner);
        url.searchParams.delete("workspace");
        assert.equal(url.pathname + url.search, path);
      }
      assert.equal(
        workspaceApi("https://other.example/api/report"),
        "https://other.example/api/report",
      );
      assert.equal(document.cookie, "lux_workspace=workspace:saved");
    } finally {
      clear();
    }
  }
});

test("dashboard links, images and full page requests carry their workspace", async () => {
  const { readdir, readFile } = await import("node:fs/promises");
  const dir = new URL("../web/", import.meta.url);
  for (const file of await readdir(dir)) {
    if (!/\.tsx?$/.test(file)) continue;
    const source = await readFile(new URL(file, dir), "utf8");
    const direct =
      /(?:\b(?:href|src|action)\s*=\s*\{?|\b(?:leaveFor|fetch|location\.assign|location\.replace|window\.open)\s*\()\s*["'`]\/api\/(?!operator\/|diagnostics\/browser)/g;
    assert.doesNotMatch(source, direct, file);
  }
});

test("review recordings and examples stay with their workspace", async () => {
  const { hostedReviewMedia } = await import("../src/reviews.ts");
  const sha = "a".repeat(40);
  const source = "https://raw.githubusercontent.com/acme/shop/" + sha + "/";
  const feed = hostedReviewMedia(
    {
      targetBranch: "main",
      repository: "acme/shop",
      hasMore: false,
      bugs: [
        {
          id: "1",
          title: "Example",
          url: "https://github.com/acme/shop/pull/1",
          sha,
          draft: false,
          evidence: {
            kind: "video",
            steps: [],
            summary: "",
            commit: sha,
            before: source + "before.mp4",
            after: source + "after.mp4",
            examples: [
              { kind: "image", src: source + "one.png", description: "One" },
            ],
          },
        },
      ],
    },
    1,
    "/api",
    "workspace:company",
  );
  const media = feed.bugs[0]!.evidence!;
  for (const url of [media.before, media.after, media.examples![0]!.src]) {
    const parsed = new URL(url, "https://lux.example");
    assert.equal(parsed.pathname, "/api/reviews/media");
    assert.equal(parsed.searchParams.get("workspace"), "workspace:company");
  }
});

test("a reloaded list recognizes the page saved before Runs", async () => {
  const { listEntry } = await import("../web/finding-view-memory.ts");
  for (const [before, after] of [
    [
      "#findings",
      "#findings?workspaceOwner=one&snooze=active&feedStatus=needs_review",
    ],
    [
      "#findings?severity=high&snooze=all",
      "#findings?snooze=all&workspaceOwner=one&severity=high",
    ],
  ] as const) {
    assert.equal(
      listEntry("entry", before, "one"),
      listEntry("entry", after, "one"),
    );
    assert.notEqual(
      listEntry("entry", before, "one"),
      listEntry("entry", after, "two"),
    );
  }
});

test("a saved feed applies its filters before the list rewrites the address", async (t) => {
  const { dashboardHash } = await import("../web/address.ts");
  const { findingViewLocation } = await import("../src/finding-view-inputs.ts");
  const original = Object.getOwnPropertyDescriptor(globalThis, "location");
  Object.defineProperty(globalThis, "location", {
    configurable: true,
    value: new URL("https://example.test/#feed?severity=high"),
  });
  t.after(() => {
    if (original) Object.defineProperty(globalThis, "location", original);
    else Reflect.deleteProperty(globalThis, "location");
  });
  assert.equal(findingViewLocation(dashboardHash())?.query.severity, "high");
});

test("Search is a page only at the root or under a workspace", async (t) => {
  const { routeFromLocation } = await import("../web/model.ts");
  const { installPage } = await import("../web/address.ts");
  for (const pathname of ["/search", "/plain/search"])
    assert.equal(routeFromLocation({ pathname, hash: "" }).name, "search");
  for (const pathname of [
    "/reviews/search",
    "/pricing/search",
    "/plain/other/search",
  ])
    assert.notEqual(routeFromLocation({ pathname, hash: "" }).name, "search");
  assert.deepEqual(
    routeFromLocation({ pathname: "/reviews/acme/search", hash: "" }),
    { name: "reviews", repository: "acme/search" },
  );
  t.after(() => {
    Reflect.deleteProperty(globalThis, "window");
    Reflect.deleteProperty(globalThis, "location");
  });
  for (const [path, address, name] of [
    ["/plain/finding/PLA-1/search", "#finding/a", "finding"],
    ["/plain/agent/1/search", "#agent/b", "agent"],
    ["/plain/project/1/search", "#findings?projectId=c", "findings"],
  ] as const) {
    const location = new URL(path, "https://lux.example");
    Object.assign(globalThis, { location, window: { location } });
    const remove = installPage({
      path,
      address,
      owner: "owner",
      requested: path,
      slug: "plain",
    });
    try {
      assert.equal(routeFromLocation(location).name, name, path);
    } finally {
      remove();
    }
  }
});

test("signing in returns to the page without the words typed into search", async () => {
  const { safeAuthRedirect, authUrl, sessionEndedUrl } =
    await import("../app/auth-redirect.ts");
  for (const [path, expected] of [
    [
      "/team/search#search?q=two+words&type=finding",
      "/team/search#search?type=finding",
    ],
    ["/team/search?q=words", "/team/search"],
    ["/search#search?q=words", "/search#search"],
    ["/#search?q=words", "/#search"],
    [
      "/team/findings?severity=low#?search=words",
      "/team/findings?severity=low",
    ],
    ["/team/findings?search=words&severity=low", "/team/findings?severity=low"],
    ["/#findings?search=words&severity=low", "/#findings?severity=low"],
    ["/team/project/3/title?search=words", "/team/project/3"],
    ["/team?search=words#findings?search=more&search=words", "/team#findings"],
  ] as const) {
    for (const link of [
      sessionEndedUrl(path),
      authUrl("/sign-in", path),
      authUrl("/sso/start", path),
    ]) {
      assert.equal(
        new URL(link, "https://lux.example").searchParams.get("redirect_url"),
        expected,
      );
    }
    assert.equal(safeAuthRedirect(path), expected);
  }
});

test("finding links keep only the words behind the hash", async (t) => {
  const { dashboardHash, installPage } = await import("../web/address.ts");
  const filters = new URLSearchParams({
    search: "tea & cake",
    severity: "high",
  });
  const suffix = "?severity=high#?search=tea+%26+cake";
  assert.equal(
    pagePath("team", "findings", filters),
    "/team/findings" + suffix,
  );
  const path = "/team/project/3";
  const here = new URL(path + suffix, "https://example.test");
  const address = "#findings?workspaceOwner=one&projectId=id&severity=high";
  assert.equal(
    sharedViewPath(here, address, address + "&search=tea+%26+cake"),
    path + suffix,
  );
  Object.assign(globalThis, { location: here });
  const clear = installPage({
    path: path + "?severity=high",
    requested: path,
    slug: "team",
    owner: "one",
    address,
  });
  t.after(() => {
    clear();
    Reflect.deleteProperty(globalThis, "location");
  });
  assert.equal(dashboardHash(), address + "&search=tea+%26+cake");
  here.hash = "#?search=coffee";
  assert.equal(dashboardHash(), address + "&search=coffee");
  here.hash = "";
  assert.equal(dashboardHash(), address);
});
