// Failure cases: the search button or "/" opens nothing, or "/" steals a key
// from a field; a code, tag, page or word in what happened finds nothing; a
// fragment of an ID matches unrelated runs; another workspace's records show;
// Enter opens a result of older words; the arrow keys, Back or a reload lose
// the search; a failed type hides the others; recent searches leak between
// workspaces or stay after Clear history; a view-only member can't search.
// Built dashboard, real handlers and PostgreSQL; only sign-in is synthetic.
// Evidence: test-results/enterprise/search-page-browser.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { Page } from "playwright";
import { enterpriseBrowser } from "./enterprise-browser.ts";
import { enterpriseFixture } from "./enterprise-fixture.ts";

const f = await enterpriseFixture("search-page");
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

async function seed(workspace: string | undefined, only: string) {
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
    name: "Checkout shop",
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
  return { first, run, agent, project };
}
const personal = await seed(undefined, "personal");
const shared = await seed(company, "company");
const app = await enterpriseBrowser(f, "search-page");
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

  for (const [label, user, workspace, data, other] of [
    ["personal", owner, "", personal, "company"],
    ["company-viewer", viewer, company, shared, "personal"],
  ] as const)
    for (const width of [1440, 390]) {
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
      await page.getByText("Search this workspace", { exact: true }).waitFor();
      assert(await field(page).evaluate((e) => e === document.activeElement));
      assert.equal(await page.title(), "Search · Lux");
      assert.deepEqual((await app.audit(page, `${name}-empty`)).findings, []);

      // Every type at once, with the words marked.
      await settled(page, "checkout");
      for (const type of ["Agents", "Runs", "Projects"])
        await group(page, type).locator("mark").first().waitFor();
      assert.equal(await group(page, "Findings").count(), 0);
      assert.deepEqual((await app.audit(page, `${name}-all`)).findings, []);

      // Down goes from the field to the results, Up returns.
      await page.keyboard.press("ArrowDown");
      assert.match(await focused(page), /^Checkout tests/);
      await page.keyboard.press("ArrowDown");
      await page.keyboard.press("ArrowUp");
      await page.keyboard.press("ArrowUp");
      assert(await field(page).evaluate((e) => e === document.activeElement));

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
      assert.deepEqual((await app.audit(page, `${name}-none`)).findings, []);

      // A type alone shows more of it, page by page, and keeps its address.
      await settled(page, "slow");
      assert.equal(await page.locator("[data-search-row]").count(), 5);
      await page
        .getByRole("button", { name: "Show all findings", exact: true })
        .click();
      await page.waitForFunction(
        () => document.querySelectorAll("[data-search-row]").length === 25,
      );
      await page
        .getByRole("button", { name: "Show more", exact: true })
        .click();
      await page.waitForFunction(
        () => document.querySelectorAll("[data-search-row]").length === 28,
      );
      assert.equal(await page.locator("[data-closed]").count(), 1);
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
      assert.deepEqual((await app.audit(page, `${name}-type`)).findings, []);
      await page.getByRole("button", { name: "All", exact: true }).click();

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
      assert.equal(
        await field(page).inputValue(),
        data.first.code.toLowerCase(),
      );

      // "/" opens an empty search, and is a letter in a field.
      await page.goto(`${new URL(page.url()).origin}/#findings`);
      await page.locator(".finding-list-row").first().waitFor();
      await page.keyboard.press("/");
      await page.getByRole("heading", { name: "Recent searches" }).waitFor();
      await page.keyboard.type("a/b");
      assert.equal(await field(page).inputValue(), "a/b");
      await field(page).fill("");
      assert.deepEqual((await app.audit(page, `${name}-recent`)).findings, []);
      await page.keyboard.press("ArrowDown");
      await page.keyboard.press("Enter");
      await group(page, "Findings").locator("mark").first().waitFor();
      assert.equal(
        await field(page).inputValue(),
        data.first.code.toLowerCase(),
      );
      await field(page).fill("");
      await page
        .getByRole("button", { name: "Clear history", exact: true })
        .click();
      await page.getByText("Search this workspace", { exact: true }).waitFor();
      assert.equal(
        await page.evaluate(
          () =>
            Object.keys(localStorage).filter((key) =>
              key.startsWith("lux-searches:"),
            ).length,
        ),
        0,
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
      assert.deepEqual((await app.audit(page, `${name}-failed`)).findings, []);
      failing = "";
      await page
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
