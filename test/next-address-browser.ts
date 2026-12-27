// Failure cases: the findings list writes its address once it has loaded, over a
// page someone chose meanwhile; Next's router repeats that address and takes
// them back; Back loads the whole page again; coming back from a page that Next
// renders, or from signing in elsewhere, or switching workspace, shows something
// else.
// Uses the production Next server and PostgreSQL. Only sign-in is synthetic.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { chromium } from "playwright";
import { clerkBuildFixture } from "./clerk-build-fixture.ts";
import { createHostedHTTPFixture } from "./hosted-http-fixture.ts";
import { performanceDatabase } from "./performance-database.ts";
import { agentSchema, projectSchema } from "../src/domain.ts";
import { PostgresStore, database as appDatabase } from "../src/postgres.ts";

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
    const now = new Date().toISOString();
    const runId = randomUUID();
    const findingId = randomUUID();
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

  const clerk = clerkBuildFixture();
  for (const [label, workspace] of [
    ["personal", ""],
    ["company", company],
  ] as const)
    for (const width of [1440, 390]) {
      const at = `${label} ${width}`;
      // Each width starts with the same unread finding. Opening it on the
      // desktop otherwise removes it from the phone's unread view.
      await pool.query(
        "UPDATE lux_records SET data=data-'readBy' WHERE owner=$1 AND kind='finding' AND data ? 'readBy'",
        [workspace || owner],
      );
      const context = await browser.newContext({
        viewport: { width, height: 844 },
        reducedMotion: "reduce",
      });
      await context.route(`${clerk.issuer}/**`, (route) => route.abort());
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
          const to = settings[index % settings.length]!;
          const what = `${at}: ${to} after ${wait}ms${remembered ? ", filtered" : ""}`;
          await page.goto("about:blank");
          await page.goto(from);
          await page.locator(".finding-inbox").first().waitFor();
          await page.waitForTimeout(wait);
          await go(to);
          await page.waitForTimeout(800);
          assert.equal(new URL(page.url()).hash, `#${to}`, what);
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
      const opened = width === 1440 ? /^#findings\?.*projectId=/ : /^#agents$/;
      const stays = async (what: string, shown = page) => {
        if (width === 1440)
          await shown
            .getByRole("button", { name: /project filter: Shop/ })
            .waitFor();
        else
          await shown
            .getByRole("heading", { name: "Agents", level: 1, exact: true })
            .waitFor();
        await shown.waitForTimeout(500);
        assert.match(new URL(shown.url()).hash, opened, `${at}: ${what}`);
      };
      let start = () => {};
      const code = new Promise<void>((resolve) => (start = resolve));
      await page.route("**/_next/static/**/*.js*", async (route) => {
        await code;
        await route.fallback();
      });
      await page.goto("about:blank");
      await page.goto(origin, { waitUntil: "commit" });
      await press.click();
      await page.waitForURL((url) => opened.test(url.hash), {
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
          const { replaceState } = History.prototype;
          History.prototype.replaceState = function (state, unused, url) {
            History.prototype.replaceState = replaceState;
            document.querySelector<HTMLAnchorElement>(link)!.click();
            Object.assign(window, { pressed: true });
            replaceState.call(this, state, unused, url);
          };
        },
        width === 1440
          ? '.sidebar-projects a[href*="projectId"], #runs-nav'
          : '.mobile-menu-bar a[href$="#runs"]',
      );
      for (const from of ["", "/#findings?severity=high&snooze=all"]) {
        await other.goto("about:blank");
        await other.goto(`${origin}${from}`);
        await other.waitForFunction(() => "pressed" in window);
        await other.waitForTimeout(1500);
        assert.match(
          new URL(other.url()).hash,
          /^#(runs$|findings\?.*projectId=)/,
          `${at}: a link as Next starts at ${from || "/"}`,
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
        await tab.waitForURL((url) => opened.test(url.hash));
        await stays("a link opened in a new tab", tab);
        await tab.close();
        assert.equal(new URL(page.url()).hash, "#findings", at);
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
        history.replaceState(
          { ...history.state, __NA: true },
          "",
          "/#findings",
        ),
      );
      await stays("an old address after a click");

      // Only a person's change is written to the address.
      await page.goto("about:blank");
      await page.goto(`${origin}/#findings`);
      await row.waitFor();
      await page.waitForTimeout(500);
      assert.equal(new URL(page.url()).hash, "#findings", at);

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
      assert.equal(new URL(page.url()).hash, "#runs", at);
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
          `${origin}/reviews`,
          `${at}: Forward to a page Next renders`,
        );

        // Pages Next renders itself, and Back to the list with its filters.
        await page.goto(`${origin}/#findings?severity=high&snooze=all`);
        await page.reload();
        for (const path of ["/pricing", "/signed-out", "/admin"]) {
          await row.waitFor();
          const { hash } = new URL(page.url());
          assert.match(hash, /severity=high/);
          await page.evaluate((path) => location.assign(path), path);
          await page.waitForURL((url) => !url.hash);
          await page.waitForLoadState();
          // A signed-in person is sent on from /signed-out to the dashboard,
          // which can add a page of its own once it starts.
          if (path === "/signed-out") {
            await row.waitFor();
            await page.waitForURL(/#findings/);
          }
          await page.goBack();
          if (path === "/signed-out" && new URL(page.url()).hash !== hash)
            await page.goBack();
          await row.waitFor();
          assert.equal(new URL(page.url()).hash, hash, `${at}: ${path}`);
          await page.locator("#runs-nav").click();
          await list.waitFor({ state: "detached" });
          await page.waitForTimeout(500);
          assert.equal(new URL(page.url()).hash, "#runs", `${at}: ${path}`);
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
        } finally {
          await held.query("ROLLBACK");
          held.release();
        }
      };
      await pressSlashWhileLoading(origin, "#search");
      const search = page.getByRole("searchbox", {
        name: "Search this workspace",
      });
      await search.waitFor();
      await page.waitForURL(`${origin}/search`);
      assert.equal(page.url(), `${origin}/search`, at);
      assert(
        await search.evaluate((input) => document.activeElement === input),
        at,
      );
      await page.keyboard.type("order");
      await page
        .locator(".search-page [data-search-row]", {
          hasText: "The order is lost",
        })
        .waitFor();

      // A copied search opens on the production route, even after a reload.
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
      await page.waitForURL(/\/#finding\//);
      await page.goBack();
      await match.waitFor();
      assert.equal(
        page.url(),
        `${origin}/search#search?q=order&type=finding`,
        at,
      );

      // Back from connecting an account elsewhere.
      await page.goto(`${origin}/?github=connected#runs`);
      await page.waitForURL(`${origin}/#runs`);
      await page
        .getByRole("dialog", { name: "Connections", exact: true })
        .waitFor();
      await page.reload();
      await page.waitForTimeout(500);
      assert.equal(page.url(), `${origin}/#runs`);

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
        assert.equal(new URL(page.url()).hash, "#runs");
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
