// Failure cases: the search button or "/" opens nothing, or "/" steals a key
// from a field; a code, tag, page or word in what happened finds nothing; a
// fragment of an ID matches unrelated runs; another workspace's records show;
// Enter opens a result of older words; the arrow keys, Back or a reload lose
// the search or its filters; a filter looks only at the rows already loaded, or
// stays on a type that doesn't have it; the filter menu leaves the screen when
// the rows change; anything shows before someone types; a
// failed type hides the others; searches an early version saved stay in the
// browser; a view-only member can't search or filter.
// Built dashboard, real handlers and PostgreSQL; only sign-in is synthetic.
// Evidence: test-results/enterprise/search-page-browser.
import { releaseCases } from "../scripts/test-cases.mjs";
import "./clerk-accounts.ts";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { Page } from "playwright";
import { enterpriseBrowser } from "./enterprise-browser.ts";
import { enterpriseFixture } from "./enterprise-fixture.ts";

const f = await enterpriseFixture("search-page");
async function workspaces() {
  const suffix = randomUUID().slice(0, 8);
  const owner = `user_owner_${suffix}`;
  const viewer = `user_viewer_${suffix}`;
  const company = (
    await f.call(owner, "/workspaces", "POST", { name: "Northwind" })
  ).data.owner as string;
  const invitation = await f.call(
    owner,
    "/workspace/invitations",
    "POST",
    { email: `${viewer}@example.test`, role: "viewer" },
    company,
  );
  assert.equal(
    (
      await f.call(viewer, "/workspace/invitations/accept", "POST", {
        token: invitation.data.token,
      })
    ).status,
    200,
  );

  const personal = await seed(owner, undefined, "personal");
  const shared = await seed(owner, company, "company");
  return { owner, viewer, company, personal, shared };
}

async function seed(
  owner: string,
  workspace: string | undefined,
  only: string,
) {
  const call = async (path: string, body: unknown) => {
    const result = await f.call(owner, path, "POST", body, workspace);
    assert.equal(result.status, 201, JSON.stringify(result.data));
    return result.data;
  };
  const put = (kind: string, record: { id: string }) =>
    f.pool.query(
      "INSERT INTO lux_records(owner,kind,id,data) VALUES($1,$2,$3,$4)",
      [workspace || `clerk:${owner}`, kind, record.id, JSON.stringify(record)],
    );
  const project = await call("/projects", {
    name: workspace ? "Checkout B" : "Checkout A",
    origin: "https://shop.example.test",
  });
  const agent = await call("/agents", {
    projectId: project.id,
    name: "Checkout tests",
    task: "Buy a lamp with a voucher and compare the total with the receipt.",
  });
  const at = (minutes: number) =>
    new Date(Date.now() - minutes * 60_000).toISOString();
  const run = {
    id: `addadd00-${randomUUID().slice(9)}`,
    agentId: agent.id,
    projectId: project.id,
    state: "completed",
    phase: "done",
    createdAt: at(60),
    updatedAt: at(60),
    completedAt: at(58),
    snapshot: { agent, project },
  };
  await put("run", run);
  const stopped = { ...run, id: randomUUID(), state: "stopped" };
  await put("run", stopped);
  const help = await call("/projects", {
    name: "Help desk",
    origin: "https://help.example.test",
  });
  const finding = async (title: string, more: object) => {
    const id = randomUUID();
    await put("finding", {
      id,
      projectId: project.id,
      runId: run.id,
      title,
      surface: "https://shop.example.test/cart",
      severity: "high",
      status: "confirmed",
      expected: "The order is placed.",
      actual: "The order is rejected.",
      impact: "Customers cannot pay.",
      steps: "Open the cart and pay.",
      basis: "The cart offers to pay.",
      suggestedFix: "Keep the saved total.",
      evidenceIds: [],
      fingerprint: id,
      createdAt: at(30),
      updatedAt: at(30),
      ...more,
    } as { id: string });
    const code = (
      await f.pool.query(
        "SELECT data->>'code' code FROM lux_records WHERE kind='finding' AND id=$1",
        [id],
      )
    ).rows[0].code as string;
    return { id, code };
  };
  const first = await finding("Bank check drops the discount", {
    tags: ["mobile"],
    actual: "The bank page says yes, then the order loses its zebra coupon.",
  });
  await finding(`Only in ${only}`, { surface: "https://shop.example.test/" });
  for (let index = 0; index < 28; index++)
    await finding(`Slow page ${index + 1}`, {
      surface: `https://shop.example.test/slow/${index + 1}`,
      queueState: index === 27 ? "fixed" : undefined,
    });
  if (!workspace)
    for (let i = 0; i < 51; i++) await finding(`Invoice page ${i + 1}`, {});
  // The last of the slow pages in every order, and the only one like it.
  await finding("Slow help page", {
    projectId: help.id,
    severity: "low",
    assigneeId: owner,
    tags: ["search only"],
    createdAt: at(60 * 24 * 50),
    updatedAt: at(60 * 24 * 50),
  });
  return { first, run, agent, project, help };
}
const { owner, viewer, company, personal, shared } = await workspaces();
let signedInAs: string | undefined;
const app = await enterpriseBrowser(
  { ...f, call: (user, ...args) => f.call(signedInAs ?? user, ...args) },
  "search-page",
);
const field = (page: Page) =>
  page.getByRole("searchbox", { name: "Search this workspace", exact: true });
const group = (page: Page, name: string) =>
  page
    .locator(".search-page section")
    .filter({ has: page.getByRole("heading", { name, exact: true }) });
const settled = async (page: Page, text: string) => {
  await field(page).fill(text);
  await page.waitForFunction(
    (q) =>
      new URLSearchParams(location.hash.split("?")[1]).get("q") === q &&
      !!document.querySelector(".search-page[data-inbox-ready]"),
    text,
  );
};
// Nothing under the filters: only the page's name and the hidden count.
const blank = (page: Page) =>
  page.waitForFunction(
    () =>
      [...document.querySelectorAll(".search-page > *")].every(
        (part) =>
          part.matches("h1.sr-only, .search-page-top") ||
          (part.matches(".sr-only") && !part.textContent),
      ) && !!document.querySelector(".search-page-top input"),
  );
const rows = (page: Page, count: number) =>
  page.waitForFunction(
    (n) =>
      !!document.querySelector(".search-page[data-inbox-ready]") &&
      document.querySelectorAll("[data-search-row]").length === n,
    count,
  );
async function auditSearch(page: Page, label: string) {
  // Contrast measurement scrolls offscreen options into view on phones.
  // Return to the same position so the next step sees what the user saw.
  const track = page
    .locator(
      ".search-page-filters [role='group'][aria-label='Show'] button[aria-pressed]",
    )
    .first();
  const left = await track.evaluate(
    (button) => button.parentElement!.scrollLeft,
  );
  const report = await app.audit(page, label);
  await track.evaluate((button, x) => {
    button.parentElement!.scrollLeft = x;
  }, left);
  return report;
}
async function checkEdges(page: Page, width: number, filtered = false) {
  const viewport = page.viewportSize()!;
  for (const size of [width, width === 390 ? 320 : 1024]) {
    // A transition can be over before Playwright gets the next frame.
    const measurement = await page
      .locator(".search-page .finding-list-title a")
      .first()
      .evaluateHandle((link, width) => {
        const read = () => ({
          title: {
            x: link.getBoundingClientRect().x,
            width: link.getBoundingClientRect().width,
            height: link.getBoundingClientRect().height,
          },
          controls: [
            ...document.querySelectorAll(
              ".search-page-filters [role='group'][aria-label='Show'] button[aria-pressed]",
            ),
          ].map((button) => {
            const box = button.getBoundingClientRect();
            return {
              label: button.textContent,
              left: box.left,
              visible:
                box.width > 0 &&
                box.height > 0 &&
                button.checkVisibility({
                  opacityProperty: true,
                  visibilityProperty: true,
                }),
            };
          }),
          edges: [
            ...document.querySelectorAll(
              ".search-group h2, .search-page-filters [role='group'][aria-label='Show'], .search-page .finding-chip:first-child",
            ),
          ].map((element) => ({
            name: element.textContent,
            x: element.getBoundingClientRect().left,
          })),
        });
        const first = new Promise<ReturnType<typeof read>>((resolve) => {
          if (innerWidth === width) resolve(read());
          else
            window.addEventListener("resize", () => resolve(read()), {
              once: true,
            });
        });
        return { first, read };
      }, size);
    await page.setViewportSize({ ...viewport, width: size });
    const frames = await measurement.evaluate(async ({ first, read }) => [
      await first,
      read(),
    ]);
    await measurement.dispose();
    for (const { title, edges, controls } of frames) {
      assert(title.width && title.height);
      assert.equal(edges.length, filtered ? 3 : 4);
      assert.deepEqual(
        controls.map((c) => c.label),
        ["All", "Findings", "Agents", "Runs", "Projects"],
      );
      assert(controls.every((c) => c.visible));
      // Check both the visible frame and the first button. The frame has a
      // one-pixel border and three pixels of padding around the buttons.
      assert(
        Math.abs(controls[0]!.left - title.x - 4) <= 1,
        `${size}px: All starts at ${controls[0]!.left}, titles at ${title.x}`,
      );

      for (const edge of edges)
        assert(
          Math.abs(edge.x - title.x) <= 1,
          `${size}px: ${edge.name} starts at ${edge.x}, titles at ${title.x}`,
        );
    }
  }
  await page.setViewportSize(viewport);
}

const pressed = (page: Page, name: string) =>
  page
    .locator(".search-page-top")
    .getByRole("button", { name, exact: true, pressed: true })
    .waitFor();
const choose = async (page: Page, filter: string, value: string) => {
  await page.getByRole("button", { name: "Filter", exact: true }).click();
  await page.getByRole("menuitem", { name: new RegExp(`^${filter}`) }).click();
  await page.getByRole("menuitemradio", { name: value, exact: true }).click();
  await page.getByRole("menu").first().waitFor({ state: "detached" });
};
const focused = (page: Page) =>
  page.evaluate(() => document.activeElement?.textContent ?? "");

try {
  // One word each for what the server matches.
  const find = async (search: string) =>
    (await f.call(owner, "/findings/search", "POST", { search })).data;
  for (const word of [personal.first.code.toLowerCase(), "MOBILE", "zebra"])
    assert.equal((await find(word)).items[0].id, personal.first.id, word);
  // A whole code comes before the longer codes that start with it.
  assert.equal(
    (await find(personal.first.code)).items[0].id,
    personal.first.id,
  );
  const runs = async (search: string) =>
    (await f.call(owner, "/history/search", "POST", { kind: "run", search }))
      .data.items.length;
  assert.equal(await runs("add"), 0, "a fragment of an ID matches nothing");
  assert.equal(await runs("addadd00"), 1);
  assert.equal(await runs(personal.run.id), 1);

  for (const [user, workspace, projectId] of [
    [owner, undefined, shared.project.id],
    [viewer, company, personal.project.id],
  ] as const) {
    for (const kind of ["finding", "agent", "run", "project"]) {
      const response = await f.call(
        user,
        kind === "finding" ? "/findings/search" : "/history/search",
        "POST",
        {
          ...(kind === "finding" ? {} : { kind }),
          projectId,
          search: kind === "finding" ? "slow" : "checkout",
        },
        workspace,
      );
      assert.equal(response.status, 200);
      assert.deepEqual(response.data.items, []);
    }
  }
  // A failed Show more retries just the missing third page.
  {
    const { context, page } = await app.page(owner, "", 1440, "dark");
    const pages: number[] = [];
    let failedPage = 3;
    // The list of workspaces can come after more results. They must stay.
    let arrive = () => {};
    const held = new Promise<void>((resolve) => (arrive = resolve));
    await page.route("**/api/findings/search", (route) => {
      const body = route.request().postDataJSON();
      if (body.search === "invoice") {
        pages.push(body.page);
        if (body.page === failedPage)
          return route.fulfill({
            status: 503,
            json: { error: "Temporarily unavailable." },
          });
      }
      return route.fallback();
    });
    await page.route("**/api/workspaces", async (route) => {
      await held;
      await route.fallback();
    });
    const list = page.waitForResponse("**/api/workspaces");
    await page.goto(
      new URL("/search#search?q=invoice&type=finding", page.url()).href,
    );
    await rows(page, 25);
    const more = page.getByRole("button", { name: "Show more" });
    await more.click();
    await rows(page, 50);
    arrive();
    await (await list).finished();
    await page.waitForLoadState("networkidle");
    assert.deepEqual(pages, [1, 2]);
    await more.click();
    const retry = page.getByRole("button", { name: "Try again" });
    await retry.waitFor();
    assert.equal(await page.locator("[data-search-row]").count(), 50);
    failedPage = 0;
    await retry.click();
    await retry.waitFor({ state: "detached" });
    assert.deepEqual(pages, [1, 2, 3, 3]);
    await rows(page, 51);

    // Back needs the third page even if the second one failed first.
    const last = page.locator("[data-search-row]").last();
    const target = await last.getAttribute("href");
    assert(target);
    await last.click();
    await page.waitForURL((url) => url.hash === target);
    await field(page).waitFor({ state: "detached" });
    pages.length = 0;
    failedPage = 2;
    await page.goBack();
    await retry.waitFor();
    await rows(page, 25);
    failedPage = 0;
    await retry.click();
    await retry.waitFor({ state: "detached" });
    assert.deepEqual(pages, [1, 2, 2, 3]);
    await rows(page, 51);
    assert.equal(
      await page.evaluate(() => document.activeElement?.getAttribute("href")),
      target,
    );
    await context.close();
  }
  // A slow search has one retry until its results arrive. If two groups
  // fail, each has its own retry and the slow notice is gone.
  {
    const { context, page } = await app.page(owner, "", 1440, "dark");
    await page.clock.install();
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    await page.route("**/api/history/search", async (route) => {
      const { kind } = route.request().postDataJSON();
      if (kind === "agent") return route.fallback();
      await held;
      return route.fulfill({
        status: 503,
        json: { error: "Temporarily unavailable." },
      });
    });
    const requested = page.waitForRequest("**/api/history/search");
    await page.goto(new URL("/search#search?q=checkout", page.url()).href);
    await requested;
    await page.clock.fastForward(8000);
    const retry = page.getByRole("button", { name: "Try again", exact: true });
    await page
      .locator(".slow-notice")
      .getByRole("button", { name: "Try again" })
      .waitFor();
    assert.equal(await retry.count(), 1);
    release();
    await group(page, "Agents").locator("mark").first().waitFor();
    await group(page, "Projects").getByRole("alert").waitFor();
    await group(page, "Runs").getByRole("alert").waitFor();
    assert.equal(await page.locator(".slow-notice").count(), 0);
    assert.equal(await retry.count(), 2);
    await page.unroute("**/api/history/search");
    await group(page, "Runs")
      .getByRole("button", { name: "Try again" })
      .click();
    for (const title of ["Runs", "Projects"])
      await group(page, title).locator("mark").first().waitFor();
    assert.equal(await retry.count(), 0);
    await context.close();
  }
  // A second tab changes the shared workspace cookie or signs in as someone
  // else. Returning must replace both the rows and the filter choices.
  for (const change of ["workspace", "account"] as const) {
    const { context, page } = await app.page(owner, "", 1440, "dark");
    const origin = new URL(page.url()).origin;
    await page.goto(`${origin}/search#search?q=slow&type=finding`);
    await rows(page, 25);
    const ids = () =>
      page
        .locator(".search-page [data-finding-id]")
        .evaluateAll((items) =>
          items.map((item) => item.getAttribute("data-finding-id")),
        );
    const previous = new Set(await ids());
    const projects = async () => {
      await page.getByRole("button", { name: "Filter", exact: true }).click();
      await page.getByRole("menuitem", { name: /^Project/ }).click();
    };
    await page.route(
      "**/api/findings/team",
      (route) =>
        route.fulfill({
          status: 403,
          json: {
            error: "Your workspace role does not permit this operation.",
          },
        }),
      { times: 1 },
    );
    await page
      .getByRole("button", { name: "Filter", exact: true })
      .press("Enter");
    await page.getByText("Ask your Lux administrator for access.").waitFor();
    assert.equal(
      await page.getByRole("menuitem", { name: "Try again" }).count(),
      0,
    );
    await page.keyboard.press("Escape");
    await page.getByRole("menu").first().waitFor({ state: "detached" });
    await page.route(
      "**/api/findings/team",
      (route) =>
        route.fulfill({
          status: 503,
          json: { error: "Temporarily unavailable." },
        }),
      { times: 1 },
    );
    await page.getByRole("button", { name: "Filter", exact: true }).click();
    const failure = page.getByText("Some filters could not be loaded.");
    await failure.waitFor();
    await page
      .getByRole("menuitem", { name: "Try again", exact: true })
      .press("Enter");
    await failure.waitFor({ state: "detached" });
    assert(await page.getByRole("menu").first().isVisible());
    await page.locator(".finding-filter-menu:focus-within").waitFor();
    await page.getByRole("menuitem", { name: /^Project/ }).click();
    const oldName = page.getByRole("menuitemradio", {
      name: personal.project.name,
    });
    await oldName.waitFor();
    await page.keyboard.press("Escape");
    await page.keyboard.press("Escape");
    await page.getByRole("menu").first().waitFor({ state: "detached" });
    const other = await context.newPage();
    await other.goto(origin);
    await other.locator("[data-inbox-ready]").waitFor();
    if (change === "workspace") {
      await other.locator(".lux-sidebar .workspace-switcher").click();
      await other.getByRole("menuitem", { name: "Switch workspace" }).click();
      await other.getByRole("menuitemradio", { name: /^Northwind/ }).click();
      await other
        .locator(".lux-sidebar .workspace-switcher")
        .filter({ hasText: "Northwind" })
        .waitFor();
    } else {
      signedInAs = viewer;
      await other.goto(`${origin}/search`);
      await field(other).waitFor();
    }
    // Headless tabs can both stay visible, so send the same return event.
    const refreshed = page.waitForResponse(/\/api\/state\?revision=/);
    await page.bringToFront();
    await page.evaluate(() =>
      document.dispatchEvent(new Event("visibilitychange")),
    );
    assert.equal((await refreshed).status(), 200);
    const count = page.locator(".search-page > [role=status]");
    if (change === "workspace") {
      await page
        .locator(".lux-sidebar .workspace-switcher")
        .filter({ hasText: "Northwind" })
        .waitFor();
      await rows(page, 25);
      await page
        .getByRole("button", { name: "Show more", exact: true })
        .click();
      await rows(page, 29);
      assert.equal(await count.textContent(), "29 results shown");
    } else {
      await page.getByText("Nothing matches “slow”").waitFor();
      assert.equal(await count.textContent(), "0 results shown");
      assert.equal(
        await page.getByRole("button", { name: "Show more" }).count(),
        0,
      );
    }
    assert(!(await ids()).some((id) => previous.has(id)), change);
    await projects();
    await page
      .getByRole("menuitemradio", { name: "All projects", exact: true })
      .waitFor();
    if (change === "workspace")
      await page
        .getByRole("menuitemradio", { name: shared.project.name })
        .waitFor();
    assert.equal(await oldName.count(), 0, change);
    signedInAs = undefined;
    await context.close();
    console.log(`changed ${change} in another tab: passed`);
  }
  // Each walkthrough gets its own workspace. Searches count against the
  // same per-minute budget as saves, even across separate browser contexts.
  for (const [width, label] of releaseCases([1440, 390], [
    "personal",
    "company-viewer",
  ] as const)) {
    const account = await workspaces();
    const [user, workspace, data, other] =
      label === "personal"
        ? ([account.owner, "", account.personal, "company"] as const)
        : ([
            account.viewer,
            account.company,
            account.shared,
            "personal",
          ] as const);
    const name = `${label}-${width}`;
    const { context, page } = await app.page(
      user,
      workspace,
      width,
      width === 390 ? "light" : "dark",
    );
    const errors: string[] = [];
    page.on("pageerror", (error) => errors.push(error.message));
    await page.locator("[data-inbox-ready]").waitFor();

    // The button opens the page, with its field ready.
    await page
      .getByRole("button", { name: "Search", exact: true })
      .filter({ visible: true })
      .click();
    await field(page).waitFor();
    await blank(page);
    assert.equal(new URL(page.url()).pathname, "/search");
    assert(await field(page).evaluate((e) => e === document.activeElement));
    // Someone who tabs back to the field sees the line under it turn blue.
    const byKey = page.locator(".search-page-top[data-by-key]");
    assert.equal(await byKey.count(), 0);
    await page.keyboard.press("Tab");
    await page.keyboard.press("Shift+Tab");
    await byKey.waitFor();
    assert.equal(
      await field(page).evaluate(
        (e) => getComputedStyle(e.parentElement!, "::after").height,
      ),
      "2px",
    );
    await page.keyboard.press("Tab");
    assert.equal(await byKey.count(), 0);
    await field(page).click();
    assert.equal(await page.title(), "Search · Lux");
    assert.deepEqual((await auditSearch(page, `${name}-empty`)).findings, []);

    // Every type at once, with the words marked.
    await settled(page, "checkout");
    for (const type of ["Agents", "Runs", "Projects"])
      await group(page, type).locator("mark").first().waitFor();
    assert.equal(await group(page, "Findings").count(), 0);
    await checkEdges(page, width);
    assert.deepEqual((await auditSearch(page, `${name}-all`)).findings, []);

    // Down goes from the field to the results, Up returns.
    await page.keyboard.press("ArrowDown");
    assert.match(await focused(page), /^Checkout tests/);
    await page.keyboard.press("ArrowDown");
    await page.keyboard.press("ArrowUp");
    await page.keyboard.press("ArrowUp");
    assert(await field(page).evaluate((e) => e === document.activeElement));

    // Back should focus the last result opened, even across groups.
    await settled(page, "check");
    for (const kind of ["Findings", "Runs"]) {
      const link = group(page, kind).getByRole("link").first();
      const linkHref = await link.getAttribute("href");
      assert(linkHref);
      await link.click();
      await page.waitForURL((url) => url.hash === linkHref);
      await field(page).waitFor({ state: "detached" });
      await page.goBack();
      await link.waitFor();
      assert.equal(
        await page.evaluate(() => document.activeElement?.getAttribute("href")),
        linkHref,
      );
    }

    // Words that only the finding's page shows are quoted on the row.
    await settled(page, "zebra");
    await group(page, "Findings")
      .locator(".search-detail mark", { hasText: "zebra" })
      .waitFor();
    await settled(page, "voucher");
    await group(page, "Agents")
      .locator(".search-detail mark", { hasText: "voucher" })
      .waitFor();
    await settled(page, `Only in ${other}`);
    await page.getByText(`Nothing matches “Only in ${other}”`).waitFor();
    assert.deepEqual((await auditSearch(page, `${name}-none`)).findings, []);

    // A type alone shows more of it, page by page, and keeps its address.
    await settled(page, "slow");
    assert.equal(await page.locator("[data-search-row]").count(), 5);
    assert.equal(
      await page
        .locator("[data-finding-id] .finding-list-state .finding-workflow-mark")
        .count(),
      5,
    );
    assert.equal(
      await page.locator("[data-finding-id] .severity-grid").count(),
      5,
    );
    assert.equal(
      await page.locator("[data-finding-id] .unread-dot").count(),
      workspace ? 0 : 5,
    );
    await page
      .getByRole("button", { name: "Show all findings", exact: true })
      .click();
    await page.waitForFunction(
      () => document.querySelectorAll("[data-search-row]").length === 25,
    );
    const viewport = page.viewportSize()!;
    for (const size of width === 390 ? [320, 820, 390] : [width]) {
      await page.setViewportSize({ ...viewport, width: size });
      await field(page).focus();
      for (let step = 0; step < 22; step++)
        await page.keyboard.press("ArrowDown");
      if (width === 390) {
        const top = await page.locator(".mobile-topbar").boundingBox();
        const search = await page.locator(".search-page-top").boundingBox();
        const menu = await page.locator(".mobile-menu").boundingBox();
        const focused = await page
          .locator("li:has([data-search-row]:focus)")
          .boundingBox();
        assert(
          menu && focused && focused.y + focused.height <= menu.y + 1,
          `${size}px: the focused row stays above the bottom menu`,
        );
        assert(
          top && search && Math.abs(search.y - top.y - top.height) <= 1,
          `${size}px: the search field stays below the mobile header`,
        );
      }
      for (let step = 0; step < 15; step++) {
        await page.keyboard.press("ArrowUp");
        const focused = page.locator("[data-search-row]:focus");
        assert(
          await focused.evaluate((link) => {
            const row = link.closest("li")!.getBoundingClientRect();
            const bar = document
              .querySelector(".search-page-top")!
              .getBoundingClientRect();
            return row.top >= bar.bottom - 1 && row.bottom <= innerHeight + 1;
          }),
          "The focused row stays below the search field",
        );
      }
      const filter = page.getByRole("button", {
        name: "Filter",
        exact: true,
      });
      if (width === 390) await filter.tap();
      else await filter.click();
      await page.getByRole("menuitem", { name: /^Project/ }).waitFor();
      await page.keyboard.press("Escape");
      await page.getByRole("menu").first().waitFor({ state: "detached" });
    }
    await page.getByRole("button", { name: "Show more", exact: true }).click();
    await page.waitForFunction(
      () => document.querySelectorAll("[data-search-row]").length === 29,
    );
    assert.equal(await page.locator("[data-closed]").count(), 1);
    const findingLinks = page.locator("[data-search-row]");
    const loaded = () =>
      findingLinks.evaluateAll((links) =>
        links.map((link) => link.getAttribute("href")),
      );
    const beforeOpen = await loaded();
    await findingLinks.last().click();
    await page.getByRole("heading", { name: "Slow help page" }).waitFor();
    await page.goBack();
    await rows(page, 29);
    assert.deepEqual(await loaded(), beforeOpen);
    assert(
      await findingLinks
        .last()
        .evaluate((link) => link === document.activeElement),
    );
    await page.goForward();
    await page.getByRole("heading", { name: "Slow help page" }).waitFor();
    await page.goBack();
    await rows(page, 29);
    assert.deepEqual(await loaded(), beforeOpen);
    assert(
      await findingLinks
        .last()
        .evaluate((link) => link === document.activeElement),
    );

    // A failed second page on Back keeps the first one and its retry.
    await findingLinks.last().click();
    await page.getByRole("heading", { name: "Slow help page" }).waitFor();
    const searchPath = "**/api/findings/search";
    await page.route(searchPath, (route) =>
      route.request().postDataJSON().page === 2
        ? route.fulfill({
            status: 503,
            json: { error: "Temporarily unavailable." },
          })
        : route.fallback(),
    );
    await page.goBack();
    await page
      .getByText("Findings could not be searched. Temporarily unavailable.")
      .waitFor();
    assert.deepEqual(await loaded(), beforeOpen.slice(0, 25));
    await page.unroute(searchPath);
    await page.getByRole("button", { name: "Try again" }).click();
    await rows(page, 29);
    assert.deepEqual(await loaded(), beforeOpen);
    assert(
      await findingLinks
        .last()
        .evaluate((link) => link === document.activeElement),
    );
    await page.reload();
    await page.waitForFunction(
      () => document.querySelectorAll("[data-search-row]").length === 25,
    );
    assert.equal(await field(page).inputValue(), "slow");
    assert.equal(
      await page
        .getByRole("button", { name: "Findings", exact: true, pressed: true })
        .count(),
      1,
    );
    assert.deepEqual((await auditSearch(page, `${name}-type`)).findings, []);
    assert.equal(
      await page
        .locator(".finding-list-title a")
        .evaluateAll(
          (links) =>
            new Set(links.map((link) => link.getBoundingClientRect().left))
              .size,
        ),
      1,
      "titles share one left edge",
    );

    // A filter reaches a finding that no loaded row shows.
    await page.getByRole("button", { name: "All", exact: true }).click();
    await rows(page, 5);
    await choose(page, "Severity", "Low");
    await rows(page, 1);
    await pressed(page, "Findings");
    const low = page.getByRole("button", {
      name: "Remove severity filter: Low",
      exact: true,
    });
    await low.waitFor();
    await checkEdges(page, width, true);
    assert.deepEqual((await auditSearch(page, `${name}-filter`)).findings, []);
    await page.reload();
    await rows(page, 1);
    await low.waitFor();
    await page.locator("[data-search-row]").click();
    await page.getByRole("heading", { name: "Slow help page" }).waitFor();
    await page.goBack();
    await rows(page, 1);
    await low.waitFor();
    await page.goForward();
    await page.getByRole("heading", { name: "Slow help page" }).waitFor();
    await page.goBack();
    await rows(page, 1);
    await low.waitFor();
    // Filters alone show nothing.
    await field(page).fill("");
    await blank(page);
    await low.waitFor();
    await settled(page, "slow");
    await rows(page, 1);
    await low.click();
    await rows(page, 25);
    assert.equal(await low.count(), 0);
    // A project stays on for every type; a severity doesn't.
    await choose(page, "Project", "Help desk");
    await choose(page, "Severity", "High");
    await page.getByText("No findings match these filters.").waitFor();
    await page.getByRole("button", { name: "All", exact: true }).click();
    await rows(page, 1);
    assert.equal(await page.locator(".finding-chip").count(), 1);
    await settled(page, "checkout");
    await page.getByText("No results match these filters.").waitFor();
    await page
      .getByRole("button", { name: "Clear filters", exact: true })
      .click();
    await group(page, "Agents").locator("mark").first().waitFor();
    await group(page, "Runs").getByRole("link").nth(1).waitFor();
    await choose(page, "Status", "Didn't finish");
    await pressed(page, "Runs");
    await rows(page, 1);
    // The rest of the filters, from their addresses.
    const far = new Date(Date.now() - 45 * 864e5).toISOString().slice(0, 10);
    for (const [filter, chip] of [
      [`assignee=${account.owner}`, "Workspace owner"],
      ["tag=search+only", "search only"],
      ["state=fixed", ""],
      [`created=custom&to=${far}&timeZone=UTC`, `Created: Any time to ${far}`],
      [`project=${data.help.id}`, "Help desk"],
    ]) {
      await page.evaluate((hash) => {
        location.hash = hash;
      }, `#search?q=slow&${filter}`);
      await rows(page, 1);
      await page.locator(".finding-chip", { hasText: chip }).waitFor();
    }
    await choose(page, "Project", "All projects");
    await rows(page, 5);

    // While newer words are on their way, no key opens an older result.
    let slow = 700;
    await page.route("**/api/findings/search", async (route) => {
      await new Promise((resolve) => setTimeout(resolve, slow));
      await route.fallback();
    });
    // A group with no previous rows takes over without a blank frame.
    await settled(page, "checkout");
    await page
      .locator(".search-page-top")
      .getByRole("button", { name: "Findings", exact: true })
      .click();
    const pending = page.locator(".search-page .pending");
    assert.equal(
      await pending.evaluate((element) => getComputedStyle(element).opacity),
      "1",
    );
    await page.getByText("Nothing matches “checkout”").waitFor();
    await page.getByRole("button", { name: "All", exact: true }).click();
    // The open menu stays put when the rows under it go away.
    await settled(page, "slow");
    await page
      .locator(".search-page-top")
      .getByRole("button", { name: "Findings", exact: true })
      .click();
    await rows(page, 25);
    await choose(page, "Project", "Help desk");
    await page.getByRole("button", { name: "Filter", exact: true }).click();
    const menu = page.getByRole("menu");
    const before = (await menu.boundingBox())!;
    assert.equal(await page.locator("[data-search-row]").count(), 25);
    assert(
      await page
        .locator(".finding-inbox-list")
        .evaluate((element) => (element as HTMLElement).inert),
    );
    await rows(page, 1);
    assert(Math.abs((await menu.boundingBox())!.y - before.y) <= 1);
    await page.keyboard.press("Escape");
    await menu.waitFor({ state: "detached" });
    await page.getByRole("button", { name: /^Remove project/ }).click();
    await page.getByRole("button", { name: "All", exact: true }).click();
    await settled(page, "zebra");
    await field(page).fill("slow page 3");
    await page.keyboard.press("ArrowDown");
    await page.keyboard.press("Enter");
    await page.getByRole("heading", { name: "Slow page 3" }).waitFor();
    await page.goBack();
    await rows(page, 1);
    slow = 0;

    // Enter waits for the results of the words on screen.
    await field(page).fill(data.first.code.toLowerCase());
    await page.keyboard.press("Enter");
    await page.waitForURL(new RegExp(`#finding/${data.first.id}$`));
    await page
      .getByRole("heading", { name: "Bank check drops the discount" })
      .waitFor();
    const back = page.getByRole("link", { name: "Search", exact: true });
    assert.equal(
      await back.getAttribute("href"),
      `#search?q=${data.first.code.toLowerCase()}`,
    );
    await page.goBack();
    await group(page, "Findings").locator("mark").first().waitFor();
    assert.equal(await field(page).inputValue(), data.first.code.toLowerCase());

    // "/" opens an empty search, and is a letter in a field.
    // The shortcut also works while the workspace is loading.
    let ready!: () => void;
    const loading = new Promise<void>((resolve) => {
      ready = resolve;
    });
    await page.route(
      "**/api/state",
      async (route) => {
        await loading;
        await route.fallback();
      },
      { times: 1 },
    );
    await page.goto(`${new URL(page.url()).origin}/#findings`);
    await page.locator(".finding-list-row").first().waitFor();
    await page.keyboard.press("/");
    await page.waitForURL("**/search");
    ready();
    await field(page).waitFor();
    await blank(page);
    await page.keyboard.type("a/b");
    assert.equal(await field(page).inputValue(), "a/b");
    await field(page).fill("");
    await blank(page);
    // What an early version saved is removed.
    await page.evaluate(() => localStorage.setItem("lux-searches:me", "[]"));
    await page.reload();
    await field(page).waitFor();
    assert.equal(
      await page.evaluate(() => localStorage.getItem("lux-searches:me")),
      null,
    );

    // One type failing leaves the others, and it can be tried again.
    let failing = "run";
    await page.route("**/api/history/search", (route) =>
      route.request().postDataJSON().kind === failing || failing === "all"
        ? route.fulfill({
            status: 503,
            contentType: "application/json",
            body: JSON.stringify({ error: "Temporarily unavailable." }),
          })
        : route.fallback(),
    );
    await settled(page, "checkout");
    await group(page, "Agents").locator("mark").first().waitFor();
    await page
      .getByText("Runs could not be searched. Temporarily unavailable.")
      .waitFor();
    assert.deepEqual((await auditSearch(page, `${name}-failed`)).findings, []);
    assert.equal(await page.locator(".search-failed").count(), 1);
    failing = "";
    await group(page, "Runs")
      .getByRole("button", { name: "Try again", exact: true })
      .click();
    await group(page, "Runs").locator("mark").first().waitFor();
    failing = "all";
    await page
      .locator(".search-page-top")
      .getByRole("button", { name: "Projects", exact: true })
      .click();
    await settled(page, "shop");
    await page.getByText("Can't search", { exact: true }).waitFor();

    if (width === 390) {
      await page.setViewportSize({ width: 320, height: 700 });
      // Five types stay on one row there, and the last can be reached.
      const last = page
        .locator(".search-page-top")
        .getByRole("button", { name: "Projects", exact: true });
      await last.scrollIntoViewIfNeeded();
      const box = (await last.boundingBox())!;
      assert(box.x + box.width <= 320 && box.height >= 40);
    }
    assert.equal(
      await page.evaluate(
        () => document.documentElement.scrollWidth > innerWidth,
      ),
      false,
    );
    assert.deepEqual(errors, []);
    await context.close();
    console.log(`${name}: passed`);
  }
} finally {
  await app.close();
  await f.close();
}
