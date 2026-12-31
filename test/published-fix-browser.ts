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
const output =
  process.env.LUX_REVIEW_SCREENSHOTS ?? "test-results/pr-conversation";
await mkdir(output, { recursive: true });
const f = await enterpriseFixture("published-fix-browser");
// There is no dispatcher or remote bucket in this fixture.
delete process.env.CRON_SECRET;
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
  head: { sha, ref: "fix/payment-retry" },
  commits: 2,
  requested_reviewers: [{ login: "maya-k" }],
  changed_files: 3,
  additions: 3,
  deletions: 1,
  mergeable: true,
  mergeable_state: "clean",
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
const evidence = pr.body;
const files = [
  {
    filename: "src/checkout/submit.ts",
    status: "modified",
    additions: 1,
    deletions: 0,
    patch: "@@ -1 +1,2 @@\n const order = checkout();\n+const key = order.id;",
  },
  {
    filename: "tests/checkout/retry.test.ts",
    status: "modified",
    additions: 1,
    deletions: 0,
    patch:
      "@@ -12 +12,2 @@\n await retry();\n+expect(charges).toHaveLength(1);",
  },
  {
    filename: "src/payments/charge.ts",
    status: "modified",
    additions: 1,
    deletions: 1,
    patch: [
      "@@ -20,8 +20,8 @@",
      " export async function charge(order: Order) {",
      "   const { amount, currency } = order;",
      "   return payments.charge({",
      "-    idempotencyKey: crypto.randomUUID(),",
      "+    idempotencyKey: order.id,",
      "     amount,",
      "     currency,",
      "   });",
      " }",
    ].join("\n"),
  },
];
let readyCalls = 0,
  push = true,
  checkState = "success";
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

    const other = randomUUID();
    await store.query(
      `INSERT INTO lux_records(owner,kind,id,data)
      SELECT owner,kind,$3::uuid,data || jsonb_build_object('id',$3::text,'title','Payment status does not refresh','severity','low','fingerprint','other')
      FROM lux_records WHERE owner=$1 AND kind='finding' AND id=$2`,
      [owner, finding, other],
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
    const notes: unknown[] = [];
    let approvals = 0;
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
          permissions: { push },
          allow_squash_merge: true,
        });
      if (path === "/user") return Response.json({ login: "reviewer" });
      if (path.endsWith("/pulls/7/commits"))
        return Response.json(
          ["Add a retry test", "Reuse the payment key"].map((message, i) => ({
            sha: i ? sha : "c".repeat(40),
            author: pr.user,
            commit: { message, author: { name: "Lux", date: pr.created_at } },
          })),
        );
      if (path.endsWith("/files")) return Response.json(files);
      if (path.endsWith("/reviews")) {
        if (req.method === "GET") return Response.json([]);
        const body = await req.json();
        assert.equal(body.event, "APPROVE");
        assert.equal(body.commit_id, sha);
        approvals++;
        return Response.json({
          ...body,
          state: "APPROVED",
          user: { login: "reviewer" },
        });
      }
      if (path.endsWith("/comments")) {
        if (path.includes("/issues/"))
          return Response.json([
            {
              created_at: pr.created_at,
              body: "Can we reuse the original key?",
              user: { login: "riley" },
            },
          ]);
        if (req.method === "GET") return Response.json(notes);
        const body = await req.json();
        assert.deepEqual(
          [body.path, body.side, body.line, body.commit_id],
          [files[2]!.filename, "RIGHT", 23, sha],
        );
        const note = { ...body, user: { login: "reviewer" } };
        notes.push(note);
        return Response.json(note);
      }
      if (path.endsWith("/pulls"))
        return Response.json([
          pr,
          { ...pr, number: 8, id: 800, title: "No publication record" },
        ]);
      if (path.endsWith("/pulls/7")) return Response.json(pr);
      if (path.endsWith("/check-runs")) {
        if (checkState === "unavailable")
          return Response.json({ message: "Unavailable" }, { status: 503 });
        if (checkState === "empty")
          return Response.json({ total_count: 0, check_runs: [] });
        return Response.json({
          total_count: 1,
          check_runs: [
            {
              name: "Checkout retry",
              status: checkState === "queued" ? "queued" : "completed",
              conclusion: checkState === "queued" ? null : checkState,
            },
          ],
        });
      }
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
      notes.length = 0;
      pr.body = evidence;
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
        await page.getByText("Ready for review", { exact: true }).waitFor();
        const titleX = (await row.boundingBox())!.x;
        const unread = await page.locator(".finding-list .unread-dot").count();
        await store.query(
          "UPDATE lux_records SET data=(data-'repairResult') || '{\"state\":\"running\"}'::jsonb WHERE owner=$1 AND kind='run' AND id=$2",
          [owner, repair.id],
        );
        await page.reload();
        const drafting = page
          .locator(".finding-repair")
          .filter({ hasText: "Drafting fix" });
        await drafting.waitFor();
        assert.equal((await row.boundingBox())!.x, titleX);
        assert.equal(
          await page.locator(".finding-list .unread-dot").count(),
          unread,
        );
        assert.equal(
          await drafting
            .locator(".finding-workflow-checking")
            .evaluate((el) => getComputedStyle(el).animationName),
          "none",
        );
        await shot("drafting");
        const neighbor = page.getByRole("link", {
          name: "Payment status does not refresh",
        });
        await neighbor.click();
        await page.waitForURL(new RegExp(other));
        if (phone) await page.goBack();
        await drafting.waitFor();
        await store.query(
          "UPDATE lux_records SET data=$3 WHERE owner=$1 AND kind='run' AND id=$2",
          [owner, repair.id, repair],
        );
        await page
          .getByText("Ready for review", { exact: true })
          .waitFor({ timeout: 10000 });
        await shot("published");
        if (!phone) await page.goBack();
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
          const response = page.waitForResponse(
            (response) =>
              response.url().endsWith("/api/reviews/search") &&
              !response.request().postDataJSON().changes,
            {
              timeout: 5000,
            },
          );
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
        const tab = (name: RegExp) => page.getByRole("tab", { name });
        const code = tab(/^Files changed/);
        const conversation = tab(/^Conversation/);
        assert.equal(await conversation.getAttribute("aria-selected"), "true");
        assert.equal(await tab(/Discussion|Evidence/).count(), 0);
        assert.equal(await page.locator(".fix-title span").innerText(), "#7");
        assert.deepEqual(
          await page.locator(".fix-branches code").allTextContents(),
          ["fix/payment-retry", "main"],
        );
        await page.getByText("maya-k").waitFor();
        await page.getByText("Can we reuse the original key?").waitFor();
        await page.locator(".fix-note [data-recording-ready=true]").waitFor();
        await shot("conversation");
        const general = page.getByRole("textbox", {
          name: "Comment",
          exact: true,
        });
        if (personal) {
          await general.fill("Review draft");
          await button("More review actions").click();
          await Promise.all([
            page.waitForResponse("**/api/reviews/search"),
            page.getByRole("menuitem", { name: "Refresh queue" }).click(),
          ]);
          await page.getByText("Can we reuse the original key?").waitFor();
          assert.equal(await general.inputValue(), "Review draft");
        }
        await conversation.press("ArrowRight");
        await page.getByText("Add a retry test").waitFor();
        await shot("commits");
        await tab(/^Commits/).press("ArrowRight");
        await page.getByText("Checkout retry", { exact: true }).waitFor();
        await shot("checks");
        await tab(/^Checks/).press("ArrowRight");
        assert.equal(await code.getAttribute("aria-selected"), "true");
        const viewed = page.getByRole("checkbox", { name: /Viewed/ });
        await viewed.nth(0).press("Space");
        await viewed.nth(1).click();
        await page.getByText("2 of 3 viewed").waitFor();
        await page.getByLabel("Jump to file").selectOption(files[2]!.filename);
        await page.getByText(/idempotencyKey: order.id/).waitFor();
        await page
          .locator(".fix-title")
          .evaluate((el) => el.scrollIntoView({ block: "end" }));
        await page.waitForFunction(
          () =>
            getComputedStyle(document.querySelector(".fix-line")!).display ===
            "grid",
        );
        await fits();
        await shot("code");
        const inline = button(/Comment on new line 23 in src/);
        if (personal) {
          await inline.press("Enter");
          await page
            .getByRole("textbox", { name: /Comment on src/ })
            .fill("@riley please verify");
          await conversation.click();
          await code.click();
          await inline.click();
          assert.equal(
            await page
              .getByRole("textbox", { name: /Comment on src/ })
              .inputValue(),
            "@riley please verify",
          );
          await button("Comment on GitHub").click();
          await page
            .locator(".fix-note")
            .getByText("@riley please verify", { exact: true })
            .waitFor();
          assert.equal(notes.length, 1);
        } else assert.equal(await inline.count(), 0);
        await conversation.click();
        await page.getByText("Can we reuse the original key?").waitFor();
        assert.equal(
          await button("Comment on GitHub").count(),
          personal ? 1 : 0,
        );
        if (personal) {
          assert.equal(await general.inputValue(), "Review draft");
          await button(/charge.ts · L23/).click();
          await page.locator(".fix-note:focus").waitFor();
          await conversation.click();
        }
        await fits();
        await page
          .getByText("Can we reuse the original key?")
          .scrollIntoViewIfNeeded();
        await shot("timeline");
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
          await page
            .getByRole("menuitem", { name: "Review history" })
            .waitFor();
          assert.equal(
            await page.getByRole("menuitem", { name: "Close PR" }).count(),
            0,
          );
          await page.keyboard.press("Escape");
          await page.getByRole("menu").waitFor({ state: "detached" });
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
          await shot("ready-confirm");
          await page.keyboard.press("Escape");
          await dialog.waitFor({ state: "hidden" });
          await ready.and(page.locator(":focus")).waitFor({ timeout: 2000 });
          await ready.click();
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
          await page.getByText("Ready to merge", { exact: true }).waitFor();
          assert.equal(readyCalls, calls + 1);
          const badge = page.locator(".fix-branches .pull-state");
          const icon = badge.locator("svg");
          assert.equal(
            await icon.count(),
            1,
            "The green check replaces the pull icon",
          );
          assert.equal(
            await button("Merge to main").evaluate(
              (el) => getComputedStyle(el).backgroundColor,
            ),
            "rgb(35, 134, 54)",
          );
          assert(!(await button("Merge to main").isDisabled()));
          await page.locator(".fix-breadcrumb").evaluate((el) => {
            for (
              let parent = el.parentElement;
              parent;
              parent = parent.parentElement
            )
              parent.scrollTop = 0;
            window.scrollTo(0, 0);
          });
          await page.locator(".fix-timeline .fix-note").nth(1).waitFor();
          await shot("pr");
          await code.click();
          await page.locator(".fix-line").first().waitFor();
          await page
            .locator(".fix-title")
            .evaluate((el) => el.scrollIntoView({ block: "end" }));
          await fits();
          if (phone) {
            for (const action of [
              "Approve",
              "Request changes",
              "Merge to main",
            ]) {
              if (action === "Merge to main")
                await button(action).scrollIntoViewIfNeeded();
              assert(
                await button(action).evaluate((el) => {
                  const box = el.getBoundingClientRect();
                  return (
                    box.bottom <=
                      document
                        .querySelector(".mobile-menu")!
                        .getBoundingClientRect().top &&
                    el.contains(
                      document.elementFromPoint(
                        box.x + box.width / 2,
                        box.y + box.height / 2,
                      ),
                    )
                  );
                }),
                action + " must be reachable above navigation",
              );
            }
          }
          await shot("open");
          if (phone) {
            await page.setViewportSize({ width: 320, height: 740 });
            await fits();
            await shot("open-320");
            await page.setViewportSize({ width: 390, height: 844 });
          }
          await conversation.click();
          await media.waitFor();
          await button("Request changes").click();
          await dialog.getByLabel("Send request to").selectOption("github");
          await dialog
            .getByLabel("What should change?")
            .fill("Check the retry case");
          assert.equal(await dialog.getByText(/paid revision/).count(), 0);
          await dialog.getByRole("button", { name: "Cancel" }).click();
          const before = approvals;
          await button("Approve").click();
          await dialog.getByText(/commit aaaaaaaaaa/).waitFor();
          assert.equal(approvals, before);
          await dialog
            .getByRole("button", { name: "Approve", exact: true })
            .click();
          await page.getByText("Approved pull request #7.").waitFor();
          assert.equal(approvals, before + 1);
          const merge = button("Merge to main");
          await merge.click();
          await dialog.getByText(/paid check/).waitFor();
          await dialog.getByText(/commit aaaaaaaaaa/).waitFor();
          await shot("merge-confirm");
          await page.keyboard.press("Escape");
          await dialog.waitFor({ state: "hidden" });
          await merge.and(page.locator(":focus")).waitFor();
          assert.equal(readyCalls, calls + 1);
          const eligible = page.getByText(/Ready to merge/);
          await refresh(503);
          await page.getByText("Pending").waitFor();
          assert.equal(await eligible.count(), 0);
          assert.equal(await merge.count(), 0);
          for (const [state, label, reason] of [
            ["failure", "Checks failed", ""],
            ["queued", "Checks running", ""],
            [
              "empty",
              "Can't merge yet",
              "GitHub hasn’t reported any checks for this commit.",
            ],
            [
              "unavailable",
              "Can't merge yet",
              "GitHub checks are unavailable.",
            ],
            ["conflict", "Merge conflicts", ""],
            [
              "unknown",
              "Can't merge yet",
              "GitHub hasn’t confirmed whether this branch can merge.",
            ],
            [
              "rules",
              "Can't merge yet",
              "GitHub’s branch rules prevent this merge.",
            ],
          ] as const) {
            checkState = ["conflict", "rules", "unknown"].includes(state)
              ? "success"
              : state;
            pr.mergeable = state !== "conflict";
            pr.mergeable_state =
              state === "rules"
                ? "blocked"
                : state === "unknown"
                  ? "unknown"
                  : "clean";
            await refresh(200);
            await badge.filter({ hasText: label }).waitFor();
            if (reason)
              await page.locator(".fix-intro").getByText(reason).waitFor();
            else assert.equal(await page.locator(".fix-intro p").count(), 0);
            assert.equal(await icon.count(), 1);
            assert.equal(await eligible.count(), 0);
            assert(await merge.isDisabled());
            await page.waitForFunction(() => {
              const el = document.querySelector(
                ".review-header button.primary-action",
              );
              return (
                el &&
                ["rgb(50, 50, 54)", "rgb(244, 244, 245)"].includes(
                  getComputedStyle(el).backgroundColor,
                )
              );
            });
            await fits();
            await shot("merge-" + state);
          }
          pr.mergeable_state = "clean";
          push = false;
          await refresh(200);
          await page.getByText(/GitHub write access is required/).waitFor();
          assert.equal(await eligible.count(), 0);
          assert.equal(await merge.count(), 0);
          push = true;
          pr.body = "";
          await refresh(200);
          await page.getByText("No comparison for this commit.").waitFor();
          assert.equal(await eligible.count(), 0);
          assert(await merge.isDisabled());
          pr.body = evidence;
          await refresh(200);
          await eligible.waitFor();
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
          .getByText(pr.draft ? "Draft" : "Ready for review", {
            exact: true,
          })
          .waitFor();
        assert.equal(await page.getByText(/Ready to merge/).count(), 0);
        pr.body = "";
        await refresh(200);
        await page.getByText("No comparison for this commit.").waitFor();
        assert.equal(await conversation.getAttribute("aria-selected"), "true");
        await code.click();
        await page.locator(".fix-line").first().waitFor();
        assert.equal(await tab(/Evidence/).count(), 0);
        if (personal) assert(await ready.isDisabled());
        await fits();
        await shot("no-evidence");
        if (phone) {
          await page.setViewportSize({ width: 320, height: 740 });
          await page.waitForFunction(
            () =>
              document.documentElement.scrollWidth <=
              document.documentElement.clientWidth,
          );
          await fits();
          await shot("narrow");
        }
        if (personal) {
          // The pull request closes while two comments are still unsent.
          const text = [
            "This stops the double charge. Please add a test for a declined card before we merge.",
            "Two partial payments on one order would share this key. Can we add the payment number?",
          ];
          pr.body = evidence;
          await refresh(200);
          await page.setViewportSize({ width, height: phone ? 844 : 900 });
          await page.emulateMedia({ colorScheme: "dark" });
          await page.reload();
          await conversation.click();
          await general.fill(text[0]!);
          await code.click();
          await page
            .getByLabel("Jump to file")
            .selectOption(files[2]!.filename);
          await inline.waitFor();
          await inline.click();
          await page
            .getByRole("textbox", { name: /Comment on src/ })
            .fill(text[1]!);
          pr.state = "closed";
          await refresh(200);
          await page.getByText("Closed #7", { exact: true }).waitFor();
          const unsent = page.locator(".review-landing details");
          assert.equal(await unsent.count(), 2);
          await page.evaluate(() => window.scrollTo(0, 0));
          await fits();
          await shot("closed-unsent");
          assert.deepEqual(await unsent.locator("summary").allTextContents(), [
            "Unsent comment",
            "Unsent comment on src/payments/charge.ts, line 23",
          ]);
          await page.emulateMedia({ colorScheme: phone ? "light" : "dark" });
          for (const value of text)
            assert(await page.getByText(value, { exact: true }).isVisible());
          const discard = button("Discard comment");
          await discard.first().click();
          await discard.click();
          assert.equal(await unsent.count(), 0);
          pr.state = "open";
          await refresh(200);
          await page.getByText("Can we reuse the original key?").waitFor();
        }
        pr.head.sha = "b".repeat(40);
        await refresh(200);
        await page
          .getByText("The commit changed since Lux published this fix.")
          .waitFor();
        assert.equal(await code.count(), 0);
        assert.equal(await page.locator(".fix-line").count(), 0);
        assert.equal(await ready.count(), 0);
        assert.equal(await button("Merge to main").count(), 0);
        await shot("stale");
        pr.head.sha = sha;
        pr.body = evidence;
        await refresh(200);
        await media.waitFor();
        await refresh(403);
        await page.getByText("Could not load GitHub").waitFor();
        await shot("denied");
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
