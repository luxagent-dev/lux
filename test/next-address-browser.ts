// Failure cases: the findings list writes its address once it has loaded, over a
// page someone chose meanwhile; Next's router repeats that address and takes
// them back; Back loads the whole page again; coming back from a page that Next
// renders, or from signing in elsewhere, or switching workspace, shows something
// else.
// Uses the production Next server and PostgreSQL. Only sign-in is synthetic.
import {
  releaseCases,
  releaseShare,
  testMatrix,
  testParts,
} from "../scripts/test-cases.mjs";
import { checkSettingsReturn } from "./findings-page.ts";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { keptPageScript } from "../web/kept-page.ts";
import { publicRoots } from "../src/page-address.ts";
import { messageLink } from "../src/message-links.ts";
import { chromium, type Page } from "playwright";
import { clerkBuildFixture, refuseClerk } from "./clerk-build-fixture.ts";
import { createHostedHTTPFixture } from "./hosted-http-fixture.ts";
import { performanceDatabase } from "./performance-database.ts";
import { agentSchema, projectSchema } from "../src/domain.ts";
import { PostgresStore, database as appDatabase } from "../src/postgres.ts";

const parts = testParts("test/next-address-browser.ts");
const database = await performanceDatabase();
process.env.LUX_TEST_DATABASE_URL = database.url;
const browser = await chromium.launch();
let app: Awaited<ReturnType<typeof createHostedHTTPFixture>> | undefined;
try {
  app = await createHostedHTTPFixture((url) => {
    process.env.DATABASE_URL = url;
    return { LUX_RUNTIME: "local" };
  });
  const { origin, pool } = app;
  if (parts.has("links")) {
    // Hold Search in its placeholder, then substitute the failed view. No
    // field ever takes focus, so the early shortcut must release the keys.
    const loading = await browser.newPage();
    await loading.route(origin + "/loading", (route) =>
      route.fulfill({
        contentType: "text/html",
        body: '<div class="lux-workspace"><main class="app-main" aria-busy="true"></main></div>',
      }),
    );
    await loading.goto(origin + "/loading");
    await loading.addScriptTag({ content: keptPageScript });
    await loading.keyboard.press("/");
    const burst = await loading.evaluate(async () => {
      const replace = History.prototype.replaceState;
      let writes = 0;
      History.prototype.replaceState = function (...args) {
        writes++;
        return replace.apply(this, args);
      };
      const press = (key: string) =>
        document.body.dispatchEvent(
          new KeyboardEvent("keydown", {
            key,
            bubbles: true,
            cancelable: true,
          }),
        );
      for (let i = 0; i < 150; i++) press("a");
      await new Promise((resolve) => setTimeout(resolve, 300));
      const main = document.querySelector("main")!;
      main.removeAttribute("aria-busy");
      main.innerHTML = '<div id="content"><div role="alert"></div></div>';
      const released = [" ", "[", "x"].map(press);
      await new Promise((resolve) => setTimeout(resolve, 300));
      return { writes, released, hash: location.hash };
    });
    assert.deepEqual(burst.released, [true, true, true]);
    assert.equal(burst.hash, "#search?q=" + "a".repeat(150));
    assert.ok(burst.writes < 10);
    await loading.close();
  }
  const user = `user_token_email_${randomUUID()}`;
  const owner = `clerk:${user}`;
  const headers = { origin, cookie: app.headers(user).cookie };
  const { csrf } = await (
    await fetch(`${origin}/api/state`, { headers })
  ).json();
  const created = await fetch(`${origin}/api/workspaces`, {
    method: "POST",
    headers: {
      ...headers,
      "content-type": "application/json",
      "x-lux-csrf": csrf,
    },
    body: JSON.stringify({ name: "Northwind" }),
  });
  assert.equal(created.status, 201);
  const company = (await created.json()).owner as string;
  let companyAgent = "";
  const records = new Map<string, { agent: string; finding: string }>();
  for (const workspace of [owner, company]) {
    const store = new PostgresStore(workspace);
    const project = await store.insert(
      "project",
      projectSchema.parse({ name: "Shop", origin: "https://shop.example" }),
    );
    const agent = await store.insert(
      "agent",
      agentSchema.parse({ projectId: project.id, name: "Checkout" }),
    );
    if (workspace === company) companyAgent = agent.id;
    const now = new Date().toISOString();
    const runId = randomUUID();
    const findingId = randomUUID();
    records.set(workspace, { agent: agent.id, finding: findingId });
    for (const [kind, record] of [
      [
        "run",
        {
          id: runId,
          agentId: agent.id,
          state: "completed",
          createdAt: now,
          completedAt: now,
          snapshot: { agent, project },
        },
      ],
      [
        "finding",
        {
          id: findingId,
          projectId: project.id,
          runId,
          createdAt: now,
          title: "The order is lost",
          severity: "high",
          status: "confirmed",
          surface: "https://shop.example/checkout",
          expected: "The order is placed.",
          actual: "The order is rejected.",
          steps: "Pay.",
          basis: "Checkout offers to pay.",
          verification: "Reproduced.",
          evidenceIds: [],
          fingerprint: findingId,
        },
      ],
    ] as const)
      await pool.query(
        "INSERT INTO lux_records(owner,kind,id,data) VALUES($1,$2,$3,$4)",
        [workspace, kind, record.id, JSON.stringify(record)],
      );
  }

  const rule = randomUUID();
  await pool.query(
    "INSERT INTO lux_github_installations(owner,installation_id,account_login,github_user_id,access_box) VALUES($1,1,'fixture',1,'unused')",
    [company],
  );
  await pool.query(
    "INSERT INTO lux_deployment_rules(id,owner,installation_id,repository_id,repository_name,agent_id) SELECT $1,owner,1,1,'shop/site',id FROM lux_records WHERE owner=$2 AND kind='agent'",
    [rule, company],
  );
  await pool.query(
    "INSERT INTO lux_preview_checks(id,owner,rule_id,repository,deployment_id,sha,preview_origin) VALUES(gen_random_uuid(),$1,$2,'shop/site',1,'a','https://shop.example')",
    [company, rule],
  );
  const clerk = clerkBuildFixture();
  const member = "user_token_email_" + randomUUID();
  await pool.query(
    "INSERT INTO lux_workspace_members(id,owner,actor,role) VALUES(gen_random_uuid(),$1,$2,'viewer')",
    [company, "clerk:" + member],
  );
  // The callback must stay on Agents after consuming the one-time query.
  // Intercept the new start before it can send the browser to the provider.
  async function restartConnection(
    page: Page,
    slug: string,
    workspace?: string,
  ) {
    const agents = origin + "/" + slug + "/agents";
    const notice = page.locator("[data-connection-restart]");
    const retry = notice.getByRole("button", { name: "Try again" });
    const row = page.locator(".agent-list-copy .name").first();
    const title = page.locator("main h1").filter({ hasText: /^Agents$/ });
    const left = (item: typeof row) =>
      item.evaluate((el) => el.getBoundingClientRect().left);
    // A release takes one of them in each workspace, and a viewer tries both.
    const providers = ["github", "linear"];
    for (const provider of workspace
      ? releaseShare(providers, workspace === company ? 1 : 0)
      : providers) {
      const callback = agents + "?" + provider + "=restart&mode=dark";
      await page.goto(callback);
      await notice.waitFor();
      await row.waitFor();
      assert.equal(page.url(), agents + "?mode=dark");
      assert.match(await notice.innerText(), new RegExp(provider, "i"));
      const edge = await left(title);
      assert.equal(await left(row), edge);
      const panel = page.locator(
        "#connections-dialog .connection-panel:visible",
      );
      if (workspace) await panel.waitFor();
      assert.equal(
        await left(notice.locator("[role=alert], [role=status]")),
        workspace ? await left(panel.locator("h3")) : edge,
      );
      const verticalOffset = await notice.evaluate((el) => {
        const middle = (item: Element) => {
          const box = item.getBoundingClientRect();
          return box.top + box.height / 2;
        };
        return (
          middle(el.querySelector(".dialog-close svg")!) -
          middle(el.querySelector("[role=alert], [role=status]")!)
        );
      });
      assert(Math.abs(verticalOffset) <= 1);
      if (!workspace) await notice.locator(".muted").waitFor();
      assert.equal(await retry.count(), workspace ? 1 : 0);
      await notice.getByRole("button", { name: "Close notice" }).press("Enter");
      await notice.waitFor({ state: "hidden" });
      if (workspace) {
        await panel.waitFor();
        await page.keyboard.press("Escape");
        await panel.waitFor({ state: "hidden" });
      }
      assert.equal(await left(title), edge);
      assert.equal(await left(row), edge);
      await page.reload();
      await row.waitFor();
      assert.equal(await notice.count(), 0);
      if (!workspace) continue;
      const start = origin + "/api/integrations/" + provider + "/start**";
      await page.route(start, (route) => route.fulfill({ body: "" }), {
        times: 1,
      });
      await page.goto(callback);
      const [request] = await Promise.all([
        page.waitForRequest(start),
        retry.click(),
      ]);
      assert.equal(
        new URL(request.url()).searchParams.get("workspace"),
        workspace,
      );
      const kind = provider === "github" ? "agent" : "finding";
      const id = records.get(workspace)![kind];
      await page.route(start, (r) => r.fulfill({ body: "" }), { times: 1 });
      const read =
        kind === "finding"
          ? page.waitForResponse(
              (response) =>
                new URL(response.url()).pathname ===
                  `/api/findings/${id}/read` &&
                response.request().method() === "PUT",
            )
          : undefined;
      await page.goto(callback + "#" + kind + "/" + id);
      await notice.waitFor();
      assert.equal(await notice.count(), 1);
      if (read) {
        assert((await read).ok());
        const heading = page.locator("[data-finding-title]");
        await heading.waitFor();
        assert.equal(
          await left(notice.locator("[role=alert], [role=status]")),
          await left(heading),
        );
      }
      const [again] = await Promise.all([
        page.waitForRequest(start),
        retry.click(),
      ]);
      const query = new URL(again.url()).searchParams;
      assert.equal(query.get("workspace"), workspace);
      assert.equal(query.get(kind + "Id"), id);
      if (kind === "finding") {
        const missing = randomUUID();
        await page.goto(callback + "#finding/" + missing);
        await page.getByText("Finding not found", { exact: true }).waitFor();
        assert.equal(await notice.count(), 1);
        assert.match(await notice.innerText(), /Couldn’t connect to Linear\./);
        assert.equal(
          await left(notice.locator("[role=alert]")),
          await left(page.locator(".finding-page-main .page-top h1")),
        );
        await page.route(start, (r) => r.fulfill({ body: "" }), { times: 1 });
        const [restart] = await Promise.all([
          page.waitForRequest(start),
          retry.click(),
        ]);
        assert.equal(
          new URL(restart.url()).searchParams.get("findingId"),
          missing,
        );
      }
    }
  }

  const destination = "/northwind/finding/NOR-1";
  const titled = destination + "/the-order-is-lost";
  if (parts.has("links")) {
    // Two tabs must keep their own downloads without changing the saved selection.
    const tabs = await browser.newContext({
      viewport: { width: 1440, height: 900 },
    });
    try {
      await tabs.route(clerk.issuer + "/**", refuseClerk);
      await tabs.addCookies([
        {
          name: "__client_uat",
          value: String(Math.floor(Date.now() / 1000)),
          url: origin,
        },
        { name: "__session", value: app.token(user), url: origin },
      ]);
      const personal = await tabs.newPage();
      const shared = await tabs.newPage();
      await personal.goto(origin + "/personal/finding/PER-1");
      await shared.goto(origin + destination);
      for (const [tab, selected] of [
        [shared, company],
        [personal, owner],
      ] as const) {
        await tab.locator("[data-finding-title]").waitFor();
        await tab
          .getByRole("button", { name: "More actions", exact: true })
          .click();
        const report = tab
          .locator('a[href*="/report"]')
          .filter({ hasText: "Download report" });
        await report.waitFor();
        const url = new URL((await report.getAttribute("href"))!, origin);
        assert.equal(url.searchParams.get("workspace"), selected);
        assert.equal((await tabs.request.get(url.href)).status(), 200);
        assert.equal(
          (
            await fetch(url, {
              headers: { cookie: app.headers("user_outsider").cookie },
            })
          ).ok,
          false,
        );
      }
      for (const width of [1440, 390]) {
        await shared.setViewportSize({ width, height: 844 });
        await shared.goto(origin + destination);
        await shared.locator("[data-finding-title]").waitFor();
        await shared.keyboard.press("/");
        await shared
          .getByRole("searchbox", { name: "Search this workspace" })
          .fill("order");
        const address = origin + "/northwind/search#search?q=order";
        await shared.waitForURL(address);
        const result = shared.locator(".search-page [data-search-row]", {
          hasText: "The order is lost",
        });
        await result.waitFor();
        await shared.reload();
        await result.waitFor();
        assert.equal(shared.url(), address);
        await result.click();
        await shared.waitForURL(origin + titled);
      }
      await shared.goto(origin + "/northwind/settings/audit");
      const [download] = await Promise.all([
        shared.waitForEvent("download"),
        shared
          .getByRole("button", { name: "Download latest 100 events" })
          .click(),
      ]);
      assert.equal(
        new URL(download.url()).searchParams.get("workspace"),
        company,
      );
      assert.equal(download.suggestedFilename(), "lux-audit.ndjson");
      assert.equal(await download.failure(), null);
      assert.ok(
        !(await tabs.cookies()).some(
          (cookie) => cookie.name === "lux_workspace",
        ),
      );
    } finally {
      await tabs.close();
    }
    const expired = app.headers(member, {
      exp: Math.floor(Date.now() / 1000) - 300,
    });
    // Older search links open at their current address, also when the session has expired.
    for (const [old, clean] of [
      [
        "/northwind/findings?search=cart&severity=high",
        "/northwind/findings?severity=high#?search=cart",
      ],
      [
        "/northwind/project/1/shop?search=cart&mode=dark",
        "/northwind/project/1?mode=dark#?search=cart",
      ],
      ["/northwind/search?q=cart", "/northwind/search#search?q=cart"],
      ["/search?q=cart", "/search#search?q=cart"],
    ] as const) {
      const response = await fetch(origin + old, {
        headers: {
          ...expired,
          "sec-fetch-dest": "document",
          accept: "text/html",
        },
        redirect: "manual",
      });
      assert.equal(response.status, 307, old);
      assert.equal(
        new URL(response.headers.get("location")!, origin).href,
        origin + clean,
      );
      assert.equal(response.headers.get("referrer-policy"), "no-referrer");
    }
    for (const path of ["/privacy", "/terms"]) {
      const publicPage = await fetch(origin + path);
      const returning = await fetch(origin + path, {
        headers: {
          ...expired,
          "sec-fetch-dest": "document",
          accept: "text/html",
        },
        redirect: "manual",
      });
      assert.equal(returning.status, 200, path);
      assert.equal(
        returning.headers.get("cache-control"),
        publicPage.headers.get("cache-control"),
      );
      assert.doesNotMatch(
        returning.headers.get("cache-control") ?? "",
        /no-store/,
      );
    }
    for (const path of [
      destination,
      "/northwind/project/1",
      "/northwind/agent/1",
    ]) {
      const nested = encodeURIComponent(path + "/the-order-is-lost");
      const response = await fetch(
        origin + path + "/the-order-is-lost?redirect_url=" + nested,
        {
          headers: {
            ...expired,
            "sec-fetch-dest": "document",
            accept: "text/html",
          },
          redirect: "manual",
        },
      );
      assert.equal(response.status, 307);
      assert.equal(
        new URL(response.headers.get("location")!, origin).href,
        origin + path,
      );
      assert.doesNotMatch(
        JSON.stringify([...response.headers]) + (await response.text()),
        /the-order-is-lost/,
      );
    }
    for (const root of [...publicRoots, "results"]) {
      for (const suffix of ["-2", "co"]) {
        const path = "/" + root + suffix + "/finding/ADM-1";
        const response = await fetch(origin + path + "/private-title", {
          headers: {
            ...expired,
            "sec-fetch-dest": "document",
            accept: "text/html",
          },
          redirect: "manual",
        });
        assert.equal(response.status, 307, path);
        assert.equal(
          new URL(response.headers.get("location")!, origin).href,
          origin + path,
          path,
        );
        assert.doesNotMatch(
          JSON.stringify([...response.headers]) + (await response.text()),
          /private-title/,
          path,
        );
      }
    }
    const stripped = await fetch(origin + titled, { redirect: "manual" });
    assert.equal(stripped.status, 307);
    assert.equal(
      new URL(stripped.headers.get("location")!, origin).href,
      origin + destination,
    );
    const signedOut = await fetch(origin + destination, { redirect: "manual" });
    assert.equal(signedOut.status, 307);
    const redirect = new URL(signedOut.headers.get("location")!, origin);
    assert.equal(redirect.pathname, "/sign-in");
    assert.equal(redirect.searchParams.get("redirect_url"), destination);
    assert.ok(!(await signedOut.text()).includes("the-order-is-lost"));
    const other = app.headers("user_token_email_" + randomUUID());
    const refused = await fetch(origin + titled, {
      headers: { cookie: other.cookie },
      redirect: "manual",
    });
    assert.equal(refused.status, 307);
    assert.equal(
      new URL(refused.headers.get("location")!, origin).pathname,
      destination,
    );
    assert.ok(!(await refused.text()).includes("the-order-is-lost"));
    for (const path of [
      destination,
      "/northwind/finding/NOR-2",
      "/unknown/finding/NOR-1",
    ]) {
      const response = await fetch(origin + path, {
        headers: { cookie: other.cookie },
      });
      assert.equal(response.status, 404);
      assert.doesNotMatch(
        await response.text(),
        /the-order-is-lost|The order is lost/,
      );
    }
  }
  if (parts.has("member")) {
    for (const [width, visit] of releaseCases(
      [1440, 390],
      ["addresses", "switching"],
    )) {
      const context = await browser.newContext({
        viewport: { width, height: 844 },
        reducedMotion: "reduce",
      });
      try {
        await context.route(clerk.issuer + "/**", refuseClerk);
        const { id, run } = (
          await pool.query(
            "SELECT id,data->>'runId' AS run FROM lux_records WHERE owner=$1 AND kind='finding'",
            [company],
          )
        ).rows[0];
        const page = await context.newPage();
        await page.goto(
          await messageLink(
            "email",
            new PostgresStore(company),
            origin,
            "finding",
            id,
          ),
        );
        const login = new URL(page.url());
        assert.equal(login.pathname, "/sign-in");
        const back = login.searchParams.get("redirect_url");
        assert.equal(back, destination);
        await context.addCookies([
          {
            name: "__client_uat",
            value: String(Math.floor(Date.now() / 1000)),
            url: origin,
          },
          { name: "__session", value: app.token(member), url: origin },
        ]);
        if (visit === "addresses") {
          const title = page.locator("[data-finding-title]");
          for (const path of [
            back,
            destination + "/earlier-title",
            "/#finding/" + id,
          ]) {
            await page.goto(origin + path);
            await title.waitFor();
            await page.waitForURL(origin + titled);
            assert.match(await title.innerText(), /The order is lost/);
            await page.reload();
            await title.waitFor();
            assert.equal(page.url(), origin + titled);
          }
          await restartConnection(page, "northwind");
          const agent = origin + "/northwind/agent/1/checkout";
          const checkout = page.getByRole("heading", {
            name: "Checkout",
            level: 1,
            exact: true,
          });
          await page.goto(origin + "/#agent/" + companyAgent);
          await page.waitForURL(agent);
          await checkout.waitFor();
          await page.reload();
          await checkout.waitFor();
          assert.equal(page.url(), agent);
          const logs = origin + "/northwind/run/1/logs?finding=NOR-1";
          await page.goto(origin + "/#logs/" + run + "?finding=" + id);
          await page.waitForURL(logs);
          await page
            .getByLabel("Search records", { exact: true })
            .first()
            .waitFor();
          await page.reload();
          await page
            .getByLabel("Search records", { exact: true })
            .first()
            .waitFor();
          assert.equal(page.url(), logs);
          await page
            .getByRole("link", { name: "Back to finding" })
            .first()
            .click();
          await title.waitFor();
          await page.waitForURL(origin + titled);
          const rename = (name: string) =>
            pool.query(
              "UPDATE lux_records SET data=jsonb_set(data,'{title}',to_jsonb($3::text)) WHERE owner=$1 AND kind='finding' AND id=$2",
              [company, id, name],
            );
          await rename("Search");
          try {
            const address = origin + destination + "/search";
            await page.goto(address);
            await title.waitFor();
            assert.equal((await title.innerText()).trim(), "Search");
            await page.goto(origin + "/northwind/findings");
            await page
              .getByRole("link", { name: "Search", exact: true })
              .click();
            await page.waitForURL(address);
            await title.waitFor();
            assert.equal((await title.innerText()).trim(), "Search");
          } finally {
            await rename("The order is lost");
          }
          continue;
        }

        const personal = (
          await pool.query("SELECT lux_workspace_slug($1) AS slug", [
            "clerk:" + member,
          ])
        ).rows[0].slug;
        const switcher = page.locator(
          width === 390
            ? ".mobile-topbar .workspace-switcher"
            : ".lux-sidebar .workspace-switcher",
        );
        for (const [from, to] of [
          ["runs", "runs"],
          ["run/1/logs", "runs"],
          ["check/1", "checks"],
          ["reviews", "reviews"],
          ["review/shop/site/1", "reviews"],
        ] as const) {
          const source = origin + "/northwind/" + from;
          await page.goto(source);
          await switcher.getByText("Northwind", { exact: true }).waitFor();
          assert.equal(page.url(), source);
          await switcher.click();
          await page
            .getByRole("menuitem", { name: "Switch workspace", exact: true })
            .click();
          await page.getByRole("menuitemradio", { name: /^Personal/ }).click();
          await page.waitForURL(origin + "/" + personal + "/" + to);
          await switcher.getByText("Personal", { exact: true }).waitFor();
          assert.equal(page.url(), origin + "/" + personal + "/" + to);
        }
      } finally {
        await context.close();
      }
    }
  }
  for (const [[label, workspace], width] of releaseCases(
    [
      ["personal", ""],
      ["company", company],
    ] as const,
    [1440, 390],
  )) {
    if (!parts.has(label)) continue;
    const slug = (
      await pool.query("SELECT lux_workspace_slug($1) AS slug", [
        workspace || owner,
      ])
    ).rows[0].slug as string;
    const urlFor = (path: string) => origin + "/" + slug + "/" + path;
    const at = `${label} ${width}`;
    const context = await browser.newContext({
      viewport: { width, height: 844 },
      reducedMotion: "reduce",
    });
    await context.route(`${clerk.issuer}/**`, refuseClerk);
    await context.addCookies(
      [
        // Not later than the session, or Clerk asks its own site again.
        { name: "__client_uat", value: `${Math.floor(Date.now() / 1000)}` },
        { name: "__session", value: app.token(user) },
        ...(workspace ? [{ name: "lux_workspace", value: workspace }] : []),
      ].map((cookie) => ({ ...cookie, url: origin })),
    );
    const page = await context.newPage();
    page.setDefaultTimeout(15_000);
    await checkSettingsReturn(page, urlFor("runs"), width === 390);
    await restartConnection(page, slug, workspace || owner);
    // The Linear return opens the finding. Start the list tests with it
    // unread again so the Unread only filter has a matching row.
    await pool.query(
      "UPDATE lux_records SET data=data-'readBy' WHERE owner=$1 AND kind='finding' AND data ? 'readBy'",
      [workspace || owner],
    );
    const list = page.locator('[data-inbox-ready="true"]');
    const row = page.getByRole("link", { name: "The order is lost" });
    const go = (hash: string) =>
      page.evaluate((hash) => {
        window.location.hash = hash;
      }, hash);

    // A page chosen at any moment while the list loads opens and stays: with
    // the usual filters, and with those a person chose before.
    const settings = ["runs", "workspace/general", "usage"];
    const moments = [0, 20, 60, 120, 200, 300, 450, 700];
    for (const remembered of [false, true]) {
      if (remembered) {
        await page.goto("about:blank");
        await page.goto(`${origin}/#findings`);
        await row.waitFor();
        await page.getByRole("button", { name: /^Filter and view/ }).click();
        await page
          .getByRole("menuitemcheckbox", { name: "Unread only" })
          .click();
        await page.waitForURL(/unreadOnly=true/);
        await page.keyboard.press("Escape");
      }
      const from = remembered ? page.url() : origin;
      for (const [index, wait] of moments.entries()) {
        // A release tries each moment once: in one of the workspaces, with or
        // without saved filters.
        if (
          testMatrix() === "release" &&
          index % 4 !== (workspace ? 2 : 0) + (remembered ? 1 : 0)
        )
          continue;
        const to = settings[index % settings.length]!;
        const what = `${at}: ${to} after ${wait}ms${remembered ? ", filtered" : ""}`;
        await page.goto("about:blank");
        await page.goto(from);
        await page.locator(".finding-inbox").first().waitFor();
        await page.waitForTimeout(wait);
        await go(to);
        await page.waitForTimeout(800);
        assert.equal(
          page.url(),
          urlFor(to.replace("workspace/", "settings/")),
          what,
        );
        await list.waitFor({ state: "detached" });
      }
    }

    // Links work before the page's code has started, and stay opened.
    const press = page
      .locator(width === 1440 ? ".lux-sidebar" : ".mobile-menu-bar")
      .getByRole("link", {
        name: width === 1440 ? "Shop" : "Agents",
        exact: true,
      });
    const opened = urlFor(width === 1440 ? "project/1" : "agents");
    const canonical = width === 1440 ? opened + "/shop" : opened;
    const stays = async (what: string, shown = page) => {
      if (width === 1440)
        await shown
          .locator(".repository-filter")
          .getByRole("button", { name: "Shop", exact: true })
          .waitFor();
      else
        await shown
          .getByRole("heading", { name: "Agents", level: 1, exact: true })
          .waitFor();
      await shown.waitForTimeout(500);
      assert.equal(shown.url(), canonical, `${at}: ${what}`);
    };
    let start = () => {};
    const code = new Promise<void>((resolve) => (start = resolve));
    await page.route("**/_next/static/**/*.js*", async (route) => {
      await code;
      await route.fallback();
    });
    await page.goto("about:blank");
    await page.goto(urlFor("findings"), { waitUntil: "commit" });
    await press.click();
    await page.waitForURL((url) => url.href === opened, {
      waitUntil: "commit",
    });
    start();
    await stays("a link before the code starts");
    await page.unroute("**/_next/static/**/*.js*");

    if (width === 1440) {
      const currentEntry = () =>
        page.evaluate(
          () =>
            (
              window as Window & {
                navigation: { currentEntry: { key: string } };
              }
            ).navigation.currentEntry.key,
        );
      const entry = await currentEntry();
      assert.ok(entry);
      await press.click();
      await stays("pressing the open project again");
      assert.equal(await currentEntry(), entry, at);
    }
    // One pressed just before Next writes the address it started with.
    await page.goto("about:blank");
    const other = await context.newPage();
    await other.addInitScript(
      (link) => {
        if (location.pathname !== "/") return;
        const { replaceState } = History.prototype;
        History.prototype.replaceState = function (state, unused, url) {
          History.prototype.replaceState = replaceState;
          const source = location.href;
          const anchor = document.querySelector<HTMLAnchorElement>(link)!;
          const target = anchor.href.includes("/project/")
            ? "project/1/shop"
            : "runs";
          anchor.click();
          // A real path can load a new document before hydration. Record
          // the click in this tab and never click again on the destination.
          sessionStorage.setItem("pressed:" + source, target);
          replaceState.call(this, state, unused, url);
        };
      },
      width === 1440
        ? '.sidebar-projects a[href*="/project/"], #runs-nav'
        : '.mobile-menu-bar a[href$="runs"]',
    );
    for (const [buffered, from] of releaseShare(
      releaseCases([false, true], ["", "/#findings?severity=high&snooze=all"]),
      workspace ? 1 : 0,
    )) {
      if (buffered)
        await other.route(origin + "/", async (route) => {
          const response = await route.fetch();
          await route.fulfill({ response, body: await response.body() });
        });
      const source = new URL(from || "/", origin).href;
      await other.goto("about:blank");
      await other.goto(source, { waitUntil: "commit" });
      await other.waitForFunction(
        (key) => sessionStorage.getItem(key),
        "pressed:" + source,
      );
      await other.waitForTimeout(1500);
      const target = await other.evaluate((key) => {
        const result = sessionStorage.getItem(key);
        sessionStorage.removeItem(key);
        return result;
      }, "pressed:" + source);
      assert.ok(target);
      assert.equal(
        other.url(),
        urlFor(target),
        `${at}: a link as Next starts at ${from || "/"}, buffered ${buffered}`,
      );
    }
    await other.close();

    // Later a link stays in the page, or opens a new tab when asked to.
    await page.goto(origin);
    await row.waitFor();
    await page.evaluate(() => Object.assign(window, { kept: true }));
    for (const click of [
      { modifiers: ["ControlOrMeta" as const] },
      { button: "middle" as const },
    ]) {
      const [tab] = await Promise.all([
        context.waitForEvent("page"),
        press.click(click),
      ]);
      await tab.waitForURL(
        (url) => url.href === opened || url.href === canonical,
      );
      await stays("a link opened in a new tab", tab);
      await tab.close();
      assert.equal(page.url(), urlFor("findings"), at);
    }
    await press.click();
    await stays("a link once the page has started");
    assert(
      await page.evaluate(() => "kept" in window),
      `${at}: a link loaded the page again`,
    );

    // Next finishes a previous route after the click, even without the
    // Navigation API. Replaying the old address must not move this entry.
    await page.evaluate(() =>
      history.replaceState({ ...history.state, __NA: true }, "", "/#findings"),
    );
    await stays("an old address after a click");

    // Only a person's change is written to the address.
    await page.goto("about:blank");
    await page.goto(`${origin}/#findings`);
    await row.waitFor();
    await page.waitForTimeout(500);
    assert.equal(page.url(), urlFor("findings"), at);

    // Back and Forward must keep the list free of default filters.
    for (const route of ["runs", "findings", "runs"]) {
      await go(route);
      await page.waitForURL(urlFor(route));
      await list.waitFor({
        state: route === "runs" ? "detached" : "visible",
      });
    }
    await page.goBack();
    await row.waitFor();
    await page.waitForTimeout(500);
    assert.equal(page.url(), urlFor("findings"), at);
    await page.goBack();
    await list.waitFor({ state: "detached" });
    await page.goForward();
    await row.waitFor();
    await page.waitForTimeout(500);
    assert.equal(page.url(), urlFor("findings"), at);

    // The filter writes synchronously. A later Next render must not
    // replay it over the next click, or over Back during that click.
    await page.getByRole("button", { name: /^Filter and view/ }).click();
    await page.getByRole("menuitemcheckbox", { name: "Unread only" }).click();
    await page.waitForURL(/unreadOnly=true/);
    const filtered = page.url();
    await page.evaluate(() => {
      location.hash = "runs";
    });
    await page.waitForTimeout(500);
    assert.equal(page.url(), urlFor("runs"), at);
    await page.goBack();
    await page.waitForURL(filtered);
    await page.evaluate(() => {
      location.hash = "agents";
      history.back();
    });
    await page.waitForURL(filtered);
    await page.waitForTimeout(500);
    assert.equal(page.url(), filtered, at);
    await row.waitFor();

    // Back from Runs to a list opened without an address keeps this page.
    await page.goto("about:blank");
    await page.goto(origin);
    await row.waitFor();
    await page.evaluate(() => Object.assign(window, { kept: true }));
    await go("runs");
    await list.waitFor({ state: "detached" });
    await page.goBack();
    await row.waitFor();
    await page.waitForTimeout(500);
    assert(
      await page.evaluate(() => "kept" in window),
      `${at}: Back loaded the page again`,
    );

    // Back to the list and on again.
    await row.click();
    await page.locator("[data-finding-title]").waitFor();
    await page.goBack();
    await row.waitFor();
    await page.goForward();
    await page.locator("[data-finding-title]").waitFor();
    if (width === 1440) {
      await page.goBack();
      await row.waitFor();
      await page.locator("#reviews-nav").click();
      await page.waitForURL("**/reviews");
      await list.waitFor({ state: "detached" });
      await page.goBack();
      await row.waitFor();
      // Next marks a page it opened a moment after the address changes. On
      // the way to a page without that mark it loads the page again, and a
      // load still running would stop the next one. So see which it was.
      await page.evaluate(() => {
        Object.assign(window, { left: true });
        sessionStorage.removeItem("forward");
        window.addEventListener(
          "popstate",
          ({ state }) =>
            sessionStorage.setItem(
              "forward",
              state && !state.__NA ? "loads" : "stays",
            ),
          { capture: true, once: true },
        );
      });
      await page.goForward();
      await page.waitForFunction(() => {
        const forward = sessionStorage.getItem("forward");
        return (
          forward === "stays" ||
          (forward === "loads" &&
            !("left" in window) &&
            document.readyState === "complete")
        );
      });
      await page
        .getByRole("heading", { name: "Reviews", level: 1, exact: true })
        .waitFor();
      await list.waitFor({ state: "detached" });
      assert.equal(
        page.url(),
        urlFor("reviews"),
        `${at}: Forward to a page Next renders`,
      );

      // Pages Next renders itself, and Back to the list with its filters.
      await page.goto(`${origin}/#findings?severity=high&snooze=all`);
      await page.reload();
      for (const path of ["/privacy", "/signed-out", "/admin"]) {
        await row.waitFor();
        const filteredUrl = page.url();
        assert.match(filteredUrl, /severity=high/);
        await page.evaluate((path) => location.assign(path), path);
        await page.waitForURL((url) => url.href !== filteredUrl && !url.hash);
        await page.waitForLoadState();
        // A signed-in person is sent on from /signed-out to the dashboard,
        // which can add a page of its own once it starts.
        if (path === "/signed-out") {
          await row.waitFor();
          await page.waitForURL(urlFor("findings"));
        }
        await page.goBack();
        if (path === "/signed-out" && page.url() !== filteredUrl)
          await page.goBack();
        await row.waitFor();
        assert.equal(page.url(), filteredUrl, `${at}: ${path}`);
        await page.locator("#runs-nav").click();
        await list.waitFor({ state: "detached" });
        await page.waitForTimeout(500);
        assert.equal(page.url(), urlFor("runs"), `${at}: ${path}`);
        await page.goBack();
      }
    }

    // Slash works in the loading frame before workspace data arrives.
    await page.goto("about:blank");
    const pressSlashWhileLoading = async (url: string, hash: string) => {
      const held = await pool.connect();
      await held.query("BEGIN");
      try {
        await held.query("LOCK TABLE lux_records IN ACCESS EXCLUSIVE MODE");
        await page.goto(url, { waitUntil: "commit" });
        await page
          .locator(
            hash === "#search"
              ? "main.app-main[aria-busy] .finding-inbox"
              : ".lux-workspace.starting .starting-page",
          )
          .first()
          .waitFor();
        // During hydration a key can reach the document but never bubble.
        await page.evaluate(() => {
          document.addEventListener(
            "keydown",
            (event) => event.stopPropagation(),
            { capture: true, once: true },
          );
        });
        await page.keyboard.press("/");
        await page.waitForURL((url) => url.hash === hash, {
          waitUntil: "commit",
        });
        if (hash === "#search") {
          await page.keyboard.type("NOR-1 m");
          // Playwright's US keyboard has no umlaut key.
          await page.locator("body").dispatchEvent("keydown", { key: "ü" });
          await page.keyboard.type("lx");
          await page.keyboard.press("Backspace");
          // Model the gap after the busy frame goes away and before
          // the lazy search field mounts, without racing the network.
          await page.evaluate(() => {
            const main = document.querySelector("main.app-main[aria-busy]")!;
            main.removeAttribute("aria-busy");
            for (const key of "ler")
              document.body.dispatchEvent(
                new KeyboardEvent("keydown", {
                  key,
                  bubbles: true,
                  cancelable: true,
                }),
              );
            main.setAttribute("aria-busy", "true");
          });
        }
      } finally {
        await held.query("ROLLBACK");
        held.release();
      }
    };
    const search = page.getByRole("searchbox", {
      name: "Search this workspace",
    });
    // A release tries one of the two addresses in each workspace.
    const addresses = releaseShare(["root", "copied"], workspace ? 1 : 0);
    if (addresses.includes("root")) {
      await pressSlashWhileLoading(origin, "#search");
      await search.waitFor();
      assert.equal(await search.inputValue(), "NOR-1 müller", at);
      await page.waitForURL(urlFor("search#search?q=NOR-1+m%C3%BCller"));
      assert(
        await search.evaluate((input) => document.activeElement === input),
        at,
      );
      await page.keyboard.type("s");
      assert.equal(await search.inputValue(), "NOR-1 müllers", at);
      await search.fill("ord");
      await page.keyboard.type("er");
      assert.equal(await search.inputValue(), "order", at);
      await page
        .locator(".search-page [data-search-row]", {
          hasText: "The order is lost",
        })
        .waitFor();
    }

    // A copied search opens on the production route, even after a reload.
    if (addresses.includes("copied")) {
      const hash = "#search?q=order&type=finding";
      await page.goto("about:blank");
      await pressSlashWhileLoading(origin + "/search" + hash, hash);
      await search.waitFor();
      assert.equal(await search.inputValue(), "order");
      await page
        .locator(".search-page-top")
        .getByRole("button", { name: "Findings", pressed: true })
        .waitFor();
      const match = page.locator(".search-page [data-search-row]", {
        hasText: "The order is lost",
      });
      await match.waitFor();
      await page.reload();
      await match.waitFor();
      await match.click();
      const finding = await pool.query(
        "SELECT data->>'code' AS code FROM lux_records WHERE owner=$1 AND kind='finding'",
        [workspace || owner],
      );
      await page.waitForURL(
        urlFor("finding/" + finding.rows[0].code + "/the-order-is-lost"),
      );
      await page.goBack();
      await match.waitFor();
      assert.equal(
        page.url(),
        urlFor("search#search?q=order&type=finding"),
        at,
      );
    }

    // Back from connecting an account elsewhere.
    await page.goto(`${origin}/?github=connected#runs`);
    await page.waitForURL(urlFor("runs"));
    await page
      .getByRole("dialog", { name: "Connections", exact: true })
      .waitFor();
    await page.reload();
    await page.waitForTimeout(500);
    assert.equal(page.url(), urlFor("runs"));

    if (width === 1440) {
      await page.locator(".lux-sidebar .workspace-switcher").click();
      await page.getByRole("menuitem", { name: "Switch workspace" }).click();
      await page
        .getByRole("menuitemradio", {
          name: workspace ? /^Personal/ : /^Northwind/,
        })
        .click();
      await page
        .locator(".lux-sidebar .workspace-switcher")
        .filter({ hasText: workspace ? "Personal" : "Northwind" })
        .waitFor();
      const switched = (
        await pool.query("SELECT lux_workspace_slug($1) AS slug", [
          workspace ? owner : company,
        ])
      ).rows[0].slug;
      assert.equal(page.url(), origin + "/" + switched + "/runs");
    }
    if (width === 390) {
      await pool.query(
        `INSERT INTO lux_records(owner,kind,id,data)
           SELECT owner,kind,extra.id,(data-'code'-'readBy') || jsonb_build_object('id',extra.id,'title','Another finding '||extra.id,'fingerprint',extra.id)
           FROM lux_records CROSS JOIN (SELECT gen_random_uuid() AS id FROM generate_series(1,50)) extra
           WHERE owner=$1 AND kind='finding'`,
        [workspace || owner],
      );
      for (const suffix of ["", "?severity=high&snooze=all"]) {
        const plain = urlFor("findings" + suffix);
        await page.goto(plain);
        await page.getByRole("button", { name: "Next page" }).click();
        const previous = page.getByRole("button", { name: "Previous page" });
        await page.waitForFunction(
          () => document.querySelectorAll("[data-finding-id]").length === 1,
        );
        const last = await page
          .locator("[data-finding-id]")
          .first()
          .getAttribute("data-finding-id");
        assert.ok(last);
        await go("runs");
        await page.waitForURL(urlFor("runs"));
        await page.reload();
        await page.getByRole("heading", { name: "Runs", level: 1 }).waitFor();
        await page.goBack();
        await page.locator(`[data-finding-id="${last}"]`).waitFor();
        assert.equal(await previous.isEnabled(), true);
        assert.equal(page.url(), plain);
      }
    }
    await context.unrouteAll({ behavior: "ignoreErrors" });
    await context.close();
    console.log(`ok   ${at}`);
  }
} finally {
  await browser.close();
  await appDatabase().end();
  await app?.close();
  await database.close();
}
