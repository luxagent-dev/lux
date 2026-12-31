// The production dashboard and API run against disposable PostgreSQL.
// Only sign-in and the provider transport are fixtures.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { chromium } from "playwright";
import { PostgresStore } from "../src/postgres.ts";
import { agentSchema } from "../src/domain.ts";
import { createLux } from "./local-server.ts";
import { enterpriseFixture } from "./enterprise-fixture.ts";
import { seal } from "../src/secrets.ts";
import { openFindingsMenu, openFindingsSubmenu } from "./findings-page.ts";

process.env.LUX_TEST_DATABASE_URL ||= process.env.DATABASE_URL;
const output = "test-results/published-fix";
await mkdir(output, { recursive: true });
const f = await enterpriseFixture("published-fix-browser");
const app = await createLux({
  directory: output + "/local",
  port: 0,
  worker: false,
});
process.env.APP_ORIGIN = app.origin;
process.env.LUX_RUNTIME = "local";
const browser = await chromium.launch(
  process.platform === "darwin" ? { channel: "chrome" } : {},
);
const admin = "user_admin",
  operator = "user_operator";

const original = globalThis.fetch;
const repository = "owner/shop",
  sha = "a".repeat(40);
const title = "Reuse the original payment key";
const focus = { x: 10, y: 10, width: 40, height: 40 };
const pr = {
  number: 7,
  id: 700,
  node_id: "PR_700",
  html_url: "https://github.com/owner/shop/pull/7",
  state: "open",
  draft: true,
  title,
  created_at: new Date().toISOString(),
  head: { sha },
  base: { ref: "main", repo: { full_name: repository } },
  user: { login: "lux" },
  body:
    "```patch-review\n" +
    JSON.stringify({
      kind: "image",
      commit: sha,
      before: `https://raw.githubusercontent.com/owner/shop/${sha}/before.png`,
      after: `https://raw.githubusercontent.com/owner/shop/${sha}/after.png`,
      summary: "Retry the original payment.",
      focus: { before: focus, after: focus },
    }) +
    "\n```",
};
let readyCalls = 0;
try {
  const company = (
    await f.call(admin, "/workspaces", "POST", { name: "Northstar" })
  ).data.owner;
  assert(company);
  const invite = await f.call(
    admin,
    "/workspace/invitations",
    "POST",
    { email: operator + "@example.test", role: "operator" },
    company,
  );
  assert.equal(
    (
      await f.call(operator, "/workspace/invitations/accept", "POST", {
        token: invite.data.token,
      })
    ).status,
    200,
  );
  for (const workspace of [undefined, company]) {
    const owner = workspace || "clerk:" + admin;
    const who = workspace ? operator : admin;
    const personal = !workspace;
    const id = (
      await f.call(
        admin,
        "/projects",
        "POST",
        { name: "Checkout", origin: "https://checkout.example" },
        workspace,
      )
    ).data.id;
    const store = new PostgresStore(owner, f.pool);
    const project = await store.get("project", id);
    const agent = await store.insert(
      "agent",
      agentSchema.parse({
        projectId: id,
        name: "Checkout",
        task: "Check the checkout",
      }),
    );
    const run = await store.insert("run", {
      agentId: agent.id,
      snapshot: { project, agent },
      state: "completed",
      phase: "explore",
      verifierSessionIds: [],
      actions: 0,
      deadline: Date.now(),
      cleanPasses: 0,
      discoveryVersion: 1,
      completedAt: new Date().toISOString(),
    });
    const finding = randomUUID();
    await f.pool.query(
      "INSERT INTO lux_records(owner,kind,id,data) VALUES($1,'finding',$2,$3)",
      [
        owner,
        finding,
        {
          id: finding,
          projectId: id,
          runId: run.id,
          createdAt: new Date().toISOString(),
          title: "Second charge after retry",
          severity: "high",
          status: "confirmed",
          impact: "A second payment",
          suggestedFix: "Remember the request",
          evidenceIds: [],
          expected: "One charge",
          actual: "Two charges",
          surface: "Checkout",
          steps: "Retry",
          fingerprint: "fixture",
        },
      ],
    );

    const repair = {
      ...run,
      id: randomUUID(),
      repair: { findingId: finding, repository, revision: 1 },
      repairResult: { number: 7, commit: sha, url: pr.html_url },
    };
    await store.query(
      "INSERT INTO lux_records(owner,kind,id,data) VALUES($1,'run',$2,$3)",
      [owner, repair.id, repair],
    );
    await store.recordPublication(await store.get("run", repair.id), pr.id);
    await store.query(
      "INSERT INTO lux_github_installations(owner,installation_id,account_login,github_user_id,access_box) VALUES($1,42,'owner',1,$2)",
      [owner, seal("fixture", `${owner}:42:github:access`)],
    );
    globalThis.fetch = async (input, init) => {
      const req = new Request(input, init),
        url = new URL(req.url);
      assert.equal(url.origin, "https://api.github.com");
      const path = url.pathname;
      if (path === "/user/installations/42/repositories")
        return Response.json({
          total_count: 1,
          repositories: [{ id: 1, full_name: repository }],
        });
      if (path === "/repos/" + repository)
        return Response.json({
          default_branch: "main",
          permissions: { push: true },
          allow_squash_merge: true,
        });
      if (path.endsWith("/pulls"))
        return Response.json([
          pr,
          { ...pr, number: 8, id: 800, title: "No publication record" },
        ]);
      if (path.endsWith("/pulls/7")) return Response.json(pr);
      if (path.endsWith("/check-runs"))
        return Response.json({
          total_count: 1,
          check_runs: [{ status: "completed", conclusion: "success" }],
        });
      if (path.endsWith("/status"))
        return Response.json({ total_count: 0, state: "pending" });
      if (path === "/graphql") {
        assert.deepEqual((await req.json()).variables, { id: pr.node_id });
        readyCalls++;
        pr.draft = false;
        return Response.json({
          data: {
            markPullRequestReadyForReview: {
              pullRequest: {
                id: pr.node_id,
                isDraft: false,
                headRefOid: pr.head.sha,
              },
            },
          },
        });
      }
      throw new Error(path);
    };
    for (const width of [1440, 390]) {
      pr.head.sha = sha;
      pr.draft = true;
      const phone = width === 390;
      const page = await browser.newPage({
        viewport: { width, height: phone ? 844 : 900 },
        reducedMotion: "reduce",
        colorScheme: phone ? "light" : "dark",
      });
      page.setDefaultTimeout(6000);
      const prefix =
        output + "/" + (personal ? "personal" : "operator") + "-" + width;
      const shot = (label: string) =>
        page.screenshot({ path: prefix + "-" + label + ".png" });
      const button = (name: string | RegExp) =>
        page.getByRole("button", { name, exact: typeof name === "string" });
      const focusPage = () =>
        page.evaluate(() => window.dispatchEvent(new Event("focus")));
      const errors: string[] = [];
      page.on("pageerror", (e) => errors.push(e.message));
      let failure = 0;
      await page.route("**/api/**", async (route) => {
        const r = route.request(),
          url = new URL(r.url());
        if (url.pathname === "/api/reviews/media")
          return route.fulfill({ path: "test/fixtures/ui-media/review.png" });
        if (url.pathname === "/api/reviews/search" && failure)
          return route.fulfill({
            status: failure,
            json: { error: "Refresh failed." },
          });
        const result = await f.call(
          who,
          url.pathname.slice(4) + url.search,
          r.method(),
          r.postData() ? r.postDataJSON() : undefined,
          workspace,
        );
        if (result.status >= 400)
          errors.push(
            [url.pathname, result.status, result.data.error].join(" "),
          );
        await route.fulfill({
          status: result.status,
          headers: Object.fromEntries(result.response.headers),
          body:
            typeof result.data === "string"
              ? result.data
              : JSON.stringify(result.data),
        });
      });
      try {
        await page.goto(app.origin + "/#findings");
        const row = page.getByRole("link", {
          name: "Second charge after retry",
        });
        await row.waitFor();
        const profile = async () => {
          if (phone) await button("Settings").click();
          await button(/^Personal menu for/).click();
          await page.getByRole("menuitem", { name: "Edit profile" }).click();
        };
        await profile();
        const name = "Jamie " + width;
        await page.getByLabel("Full name").fill(name);
        await page
          .locator("#personal-profile-dialog input[type=file]")
          .setInputFiles("test/fixtures/ui-media/review.png");
        await page.locator("#personal-profile-dialog img").waitFor();
        await shot("profile");
        await button("Save changes").click();
        await page
          .locator("#personal-profile-dialog")
          .waitFor({ state: "detached" });
        await page.reload();
        await row.waitFor();
        await profile();
        assert.equal(await page.getByLabel("Full name").inputValue(), name);
        await page.locator("#personal-profile-dialog img").waitFor();
        await button("Cancel").click();
        if (phone) await button("Close Settings").click();
        await openFindingsMenu(page);
        await openFindingsSubmenu(page, /^Severity/);
        await page
          .getByRole("menuitemradio", { name: "High", exact: true })
          .click();
        await page.keyboard.press("Escape");
        await page.keyboard.press("Escape");
        await page.waitForURL(/severity=high/);
        const filtered = page.url();
        await page
          .locator(
            (phone ? ".mobile-topbar" : ".lux-sidebar") +
              " .workspace-switcher",
          )
          .click();
        await page.getByText("Workspace settings", { exact: true }).click();
        await page.getByRole("link", { name: "Back to Findings" }).click();
        await page.waitForURL(filtered);
        await page
          .locator(".finding-chips")
          .getByText("High", { exact: true })
          .waitFor();
        if (!phone) {
          await page
            .locator(".sidebar-projects")
            .getByRole("link", { name: "Checkout" })
            .click();
          const chip = page
            .locator(".finding-chips")
            .getByText("Checkout", { exact: true });
          await page.locator(".clear-project").waitFor();
          await button("Projects").click();
          await chip.waitFor();
          await shot("folded");
          await button("Projects").click();
          await chip.waitFor({ state: "hidden" });
          await page.keyboard.press("[");
          await chip.waitFor();
          await shot("collapsed");
          await page.keyboard.press("[");
          await chip.waitFor({ state: "hidden" });
        }
        await row.click();
        const review = page.getByRole("link", {
          name: "Review fix",
          exact: true,
        });
        await review.waitFor();
        await review.scrollIntoViewIfNeeded();
        await shot("finding");
        const refresh = async (status: number) => {
          failure = status === 200 ? 0 : status;
          const response = page.waitForResponse("**/api/reviews/search", {
            timeout: 5000,
          });
          await focusPage();
          assert.equal((await response).status(), status);
        };
        await refresh(503);
        await page.waitForLoadState("networkidle");
        await shot("finding-transient");
        assert(await review.isVisible(), "A transient failure hid Review fix");
        assert.equal(await button("Retry status").count(), 0);
        await refresh(403);
        await button("Retry status").waitFor();
        assert.equal(await review.count(), 0);
        assert.equal(
          await page.getByText("Draft #7", { exact: true }).count(),
          0,
        );
        await refresh(503);
        await page.waitForLoadState("networkidle");
        assert.equal(await review.count(), 0);
        failure = 0;
        await button("Retry status").click();
        await review.waitFor();
        pr.head.sha = "b".repeat(40);
        await focusPage();
        await page
          .getByText("The commit changed since Lux published this fix.")
          .waitFor();
        assert.equal(await review.count(), 0);
        await page.getByText("Draft #7", { exact: true }).waitFor();
        await page.locator(".review-fix-links").scrollIntoViewIfNeeded();
        await shot("changed");
        pr.head.sha = sha;
        await focusPage();
        await review.click();
        const media = page.locator('[data-recording-ready="true"]');
        await media.waitFor();
        await page
          .getByRole("link", { name: "Review queue", exact: true })
          .click();
        const link = page.getByRole("link", { name: title, exact: true });
        await link.waitFor();
        assert.equal(await page.locator(".review-link").count(), 1);
        await page.locator(".review-landing[data-review-ready]").waitFor();
        const search = page.getByRole("searchbox", { name: "Search fixes" });
        await page.locator(".review-row").getByText("Checkout").waitFor();
        await page.locator(".review-row").getByText("High").waitFor();
        const fits = async () =>
          assert(
            await page.evaluate(
              () =>
                document.documentElement.scrollWidth <=
                document.documentElement.clientWidth,
            ),
          );
        await fits();
        await shot("queue");
        await search.fill("unrelated");
        await page.getByText("No fixes match your filters.").waitFor();
        await search.fill("payment");
        await button("Filter").press("Enter");
        await page.getByRole("menuitemradio", { name: "Draft" }).press("Enter");
        await button("Filter").click();
        await page.getByRole("menuitemradio", { name: /High/ }).click();
        await link.focus();
        await page.keyboard.press("Tab");
        assert.equal(
          await page.locator(":focus").getAttribute("href"),
          pr.html_url,
        );
        await page.keyboard.press("Shift+Tab");
        await page.keyboard.press("Enter");
        await media.waitFor();
        await fits();
        assert.equal(
          await page
            .getByRole("link", { name: "View on GitHub" })
            .getAttribute("href"),
          pr.html_url,
        );
        await page.getByRole("tab", { name: "Slider" }).click();
        const slider = page.getByRole("slider", { name: "Wipe position" });
        await slider.press("ArrowRight");
        assert(Number(await slider.getAttribute("aria-valuenow")) > 50);
        await page.getByRole("tab", { name: "Side by side" }).click();
        await page.goBack();
        await link.waitFor();
        assert.equal(await search.inputValue(), "payment");
        assert(await button("Clear status filter").isVisible());
        assert(await button("Clear severity filter").isVisible());
        assert(await link.evaluate((el) => el === document.activeElement));
        await page.goForward();
        await media.waitFor();
        if (personal) {
          await button("Request changes").click();
          await page
            .getByRole("dialog")
            .getByRole("button", { name: "Cancel" })
            .click();
        } else {
          assert.equal(await button("Request changes").count(), 0);
          await button("More review actions").click();
          assert.equal(
            await page.getByRole("menuitem", { name: "Close PR" }).count(),
            0,
          );
          await page.keyboard.press("Escape");
          await page.getByRole("menu").waitFor({ state: "hidden" });
        }
        const ready = button("Mark ready for review"),
          calls = readyCalls;
        if (personal) await ready.scrollIntoViewIfNeeded();
        await shot("draft");
        if (personal) {
          await ready.click();
          const dialog = page.getByRole("dialog");
          await dialog.getByText(/commit aaaaaaaaaa/).waitFor();
          assert.equal(readyCalls, calls);
          await dialog.getByRole("button", { name: "Cancel" }).click();
          assert.equal(readyCalls, calls);
          await ready.click();
          const sent = page.waitForRequest("**/api/reviews/decision");
          await dialog
            .getByRole("button", { name: "Mark ready", exact: true })
            .click();
          const decision = (await sent).postDataJSON();
          assert.equal(decision.sha, sha);
          assert.equal(decision.action, "ready");
          assert.equal(decision.number, 7);
          await page.getByText("Open #7", { exact: true }).waitFor();
          assert.equal(readyCalls, calls + 1);
          assert(!(await button("Merge to main").isDisabled()));
          await shot("open");
        } else {
          assert.equal(await ready.count(), 0);
          assert.equal(await button("Merge to main").count(), 0);
          assert.equal(readyCalls, calls);
        }
        await refresh(503);
        await page.waitForLoadState("networkidle");
        assert(await media.isVisible());
        assert.equal(await page.getByText("Could not load GitHub").count(), 0);
        pr.draft = !pr.draft;
        await refresh(200);
        await page
          .getByText(pr.draft ? "Draft #7" : "Open #7", { exact: true })
          .waitFor();
        await refresh(403);
        await page.getByText("Could not load GitHub").waitFor();
        assert.equal(await media.count(), 0);
        assert.equal(await page.getByText("View finding").count(), 0);
        assert.equal(await page.locator(".review-queue-entry").count(), 0);
        assert.deepEqual(errors, []);
        console.log("Passed", prefix);
      } catch (e) {
        console.log(
          (await page.locator("body").innerText()).slice(-1000),
          errors,
        );
        await shot("failed");
        throw e;
      } finally {
        await page.close();
      }
    }
    globalThis.fetch = original;
  }
} finally {
  globalThis.fetch = original;
  await browser.close();
  await app.close();
  await f.close();
}
