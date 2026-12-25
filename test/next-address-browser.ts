// Failure cases: Next's router repeats an address the dashboard wrote, after
// someone has chosen another page, and takes them back; going back to the list
// loads the whole page again; coming back from a page that Next renders, or from
// signing in elsewhere, or switching workspace, shows something else.
// Uses the production Next server and PostgreSQL. Only sign-in is synthetic.
import { chooseTheme } from "./settings-page.ts";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { chromium } from "playwright";
import { clerkBuildFixture } from "./clerk-build-fixture.ts";
import { createHostedHTTPFixture } from "./hosted-http-fixture.ts";
import { performanceDatabase } from "./performance-database.ts";
import { agentSchema, projectSchema } from "../src/domain.ts";
import { PostgresStore, database as appDatabase } from "../src/postgres.ts";

// What someone chooses in the moment after the dashboard writes an address.
type Hurried = Window & { hurry?: { after: string; to: string }; kept?: true };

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
      await page.addInitScript(() => {
        const write = History.prototype.replaceState;
        History.prototype.replaceState = function (...args) {
          write.apply(this, args);
          const { hurry } = window as Hurried;
          if (!hurry || !String(args[2]).includes(hurry.after)) return;
          delete (window as Hurried).hurry;
          window.location.hash = hurry.to;
        };
      });
      const list = page.locator('[data-inbox-ready="true"]');
      const row = page.getByRole("link", { name: "The order is lost" });
      const stays = async (hash: string, what: string) => {
        await page.waitForFunction(() => !(window as Hurried).hurry);
        // Next repeats an address within a frame or two. Allow far longer.
        await page.waitForTimeout(1000);
        assert.equal(new URL(page.url()).hash, hash, `${at}: ${what}`);
        await list.waitFor({ state: "detached" });
      };

      // Settings, chosen just as the list writes its filters on the first load.
      await page.addInitScript(() => {
        if (location.pathname === "/" && !sessionStorage.getItem("hurried"))
          (window as Hurried).hurry = {
            after: "#findings?",
            to: "workspace/general",
          };
        sessionStorage.setItem("hurried", "yes");
      });
      await page.goto(origin);
      await stays("#workspace/general", "settings during the first load");

      // Usage, chosen just after going Back to the page that was loaded.
      await page.goto(`${origin}/#runs`);
      await page.reload();
      const heading = (name: string) =>
        page.getByRole("heading", { name, level: 1, exact: true });
      await heading("Runs").waitFor();
      await page.evaluate(() => {
        window.location.hash = "agents";
      });
      await heading("Agents").waitFor();
      await page.evaluate(() => {
        window.addEventListener(
          "popstate",
          () => queueMicrotask(() => (window.location.hash = "usage")),
          { once: true },
        );
        window.history.back();
      });
      await page.waitForURL("**/#usage");
      await stays("#usage", "usage after Back");

      // Runs, chosen just as a theme is saved in the address.
      await page.goto(`${origin}/#findings`);
      await row.waitFor();
      await page.evaluate(() => {
        (window as Hurried).hurry = { after: "mode=", to: "runs" };
      });
      await chooseTheme(page, "Dark", width === 390);
      await stays("#runs", "runs after a theme");

      // Back to the list and on again, without loading the page again.
      await page.goto(`${origin}/#findings`);
      await row.waitFor();
      await page.evaluate(() => {
        (window as Hurried).kept = true;
      });
      await row.click();
      await page.locator("[data-finding-title]").waitFor();
      await page.goBack();
      await row.waitFor();
      await page.goForward();
      await page.locator("[data-finding-title]").waitFor();
      assert(
        await page.evaluate(() => (window as Hurried).kept),
        `${at}: Back loaded the page again`,
      );
      if (width === 1440) {
        await page.goBack();
        await row.waitFor();
        await page.locator("#reviews-nav").click();
        await page.waitForURL("**/reviews");
        await list.waitFor({ state: "detached" });
        await page.goBack();
        await row.waitFor();
        await page.goForward();
        await page.waitForURL("**/reviews");
        assert(
          await page.evaluate(() => (window as Hurried).kept),
          `${at}: Reviews loaded the page again`,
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
            await page.waitForURL(/#findings\?/);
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
      await context.close();
      console.log(`ok   ${at}`);
    }
} finally {
  await browser.close();
  await appDatabase().end();
  await app?.close();
  await database.close();
}
