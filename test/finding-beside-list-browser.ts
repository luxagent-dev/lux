// Failure cases: opening a finding moves the list or leaves the finding's dot;
// the sidebar and the empty side disagree about how many are unread; a key that
// only moves through the list marks a finding read; a finding opened from
// "Unread only" vanishes from it; stepping past a page leaves the list behind;
// a new finding is not counted until a reload; a view-only member, who cannot
// save what they read, is told everything is unread; a narrow screen shows both.
// Built dashboard, real handlers and PostgreSQL; only sign-in is synthetic.
// Evidence: test-results/enterprise/finding-beside-list-browser.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { Page } from "playwright";
import { enterpriseBrowser } from "./enterprise-browser.ts";
import { enterpriseFixture } from "./enterprise-fixture.ts";
import { checkRowEdges, pickInFindingsMenu } from "./findings-page.ts";
import { FINDINGS_PAGE } from "../web/finding-list-page.ts";

const f = await enterpriseFixture("finding-beside-list");
const suffix = randomUUID().slice(0, 8);
const owner = `user_owner_${suffix}`;
const operator = `user_operator_${suffix}`;
const viewer = `user_viewer_${suffix}`;
const company = (
  await f.call(owner, "/workspaces", "POST", { name: "Northwind" })
).data.owner as string;
for (const [user, role] of [
  [operator, "operator"],
  [viewer, "viewer"],
] as const) {
  const invitation = await f.call(
    owner,
    "/workspace/invitations",
    "POST",
    { email: `${user}@example.test`, role },
    company,
  );
  const joined = await f.call(user, "/workspace/invitations/accept", "POST", {
    token: invitation.data.token,
  });
  assert.equal(joined.status, 200);
}

const count = FINDINGS_PAGE + 3;
const unread = 3;
const at = (minutes: number) =>
  new Date(Date.now() - minutes * 60_000).toISOString();
async function seed(workspace?: string) {
  const call = async (path: string, body: unknown) => {
    const result = await f.call(owner, path, "POST", body, workspace);
    assert(result.status < 300, JSON.stringify(result.data));
    return result.data;
  };
  const project = await call("/projects", {
    name: "Shop",
    origin: "https://shop.example.test",
  });
  const agent = await call("/agents", {
    projectId: project.id,
    name: "Shop tests",
  });
  const put = (kind: string, record: { id: string }) =>
    f.pool.query(
      "INSERT INTO lux_records(owner,kind,id,data) VALUES($1,$2,$3,$4)",
      [workspace || `clerk:${owner}`, kind, record.id, JSON.stringify(record)],
    );
  const run = {
    id: randomUUID(),
    agentId: agent.id,
    projectId: project.id,
    state: "completed",
    phase: "done",
    createdAt: at(90),
    updatedAt: at(90),
    completedAt: at(89),
    snapshot: { agent, project },
  };
  await put("run", run);
  const add = async (title: string, minutes: number, read: boolean) => {
    const id = randomUUID();
    await put("finding", {
      id,
      projectId: project.id,
      runId: run.id,
      title,
      surface: "https://shop.example.test/checkout",
      severity: "high",
      status: "confirmed",
      expected: "The order is placed.",
      actual: "The order is rejected.",
      impact: "Customers cannot pay.",
      steps: "Open checkout and pay.",
      basis: "Checkout offers to pay.",
      suggestedFix: "Keep the saved total.",
      evidenceIds: [],
      fingerprint: id,
      ...(read ? { readBy: { [owner]: at(1), [operator]: at(1) } } : {}),
      createdAt: at(minutes),
      updatedAt: at(minutes),
    } as { id: string });
    return id;
  };
  const ids: string[] = [];
  for (let index = 0; index < count; index++)
    ids.push(await add(`Finding ${index + 1}`, index + 1, index >= unread));
  return { ids, add };
}
const personal = await seed();
const shared = await seed(company);
const app = await enterpriseBrowser(f, "finding-beside-list");

const row = (page: Page, id: string) =>
  page.locator(`.finding-list-row[data-finding-id="${id}"]`);
const ready = (page: Page) =>
  page.locator('[data-inbox-ready="true"] .finding-list-row a').first();
const heading = (page: Page, name: string) =>
  page.getByRole("heading", { name, level: 1, exact: true });
const nothingOpen = (page: Page, text: string) =>
  page.locator(".finding-none").getByText(text, { exact: true }).waitFor();
const sidebarCount = (page: Page, value: number) =>
  page.waitForFunction(
    (text) =>
      document.querySelector("#findings-nav")?.textContent?.trim() === text,
    value ? `Findings${value}` : "Findings",
  );
/** The page reads everything again when someone returns to its tab. */
const comeBack = (page: Page) =>
  page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
const listTop = (page: Page) =>
  page.locator(".finding-inbox-list").evaluate((list) => list.scrollTop);
const readBy = async (id: string, user: string) =>
  (
    await f.pool.query(
      "SELECT data->'readBy'->>$2 AS at FROM lux_records WHERE kind='finding' AND id=$1",
      [id, user],
    )
  ).rows[0].at as string | null;

try {
  for (const [label, user, workspace, { ids, add }] of [
    ["personal", owner, "", personal],
    ["company", operator, company, shared],
  ] as const) {
    const { page, context } = await app.page(
      user,
      workspace,
      1440,
      workspace ? "light" : "dark",
    );
    page.setDefaultTimeout(15_000);
    const { origin } = new URL(page.url());
    await page.goto(`${origin}/#findings`);
    await ready(page).waitFor();

    // Nothing is open, and both counts say the same.
    await nothingOpen(page, `${unread} unread findings`);
    await sidebarCount(page, unread);
    assert.equal(await page.locator("[data-selected]").count(), 0);
    const { edge } = await checkRowEdges(page);
    const panes = await page.evaluate(() => {
      const list = document.querySelector(".finding-list-pane")!;
      const box = list.getBoundingClientRect();
      const finding = document
        .querySelector(".finding-pane")!
        .getBoundingClientRect();
      return {
        line: getComputedStyle(list).borderRightWidth,
        gap: finding.left - box.right,
        sideways: document.documentElement.scrollWidth > innerWidth,
      };
    });
    assert.deepEqual(panes, { line: "1px", gap: 0, sideways: false });

    // Keys move through the list and mark nothing read. Enter opens.
    await page.keyboard.press("j");
    await page.keyboard.press("j");
    await page.keyboard.press("k");
    await page.keyboard.press("j");
    assert.match(page.url(), /#findings\?/);
    assert(
      await row(page, ids[1]!)
        .getByRole("link")
        .evaluate((link) => link === document.activeElement),
    );
    assert.equal(await readBy(ids[1]!, user), null);
    await page.keyboard.press("Enter");
    await heading(page, "Finding 2").waitFor();
    await sidebarCount(page, unread - 1);
    await row(page, ids[1]!).and(page.locator('[data-read="true"]')).waitFor();
    assert.equal(
      await row(page, ids[1]!).getByRole("link").getAttribute("aria-current"),
      "true",
    );
    await checkRowEdges(page, edge);
    await page.getByText(`2 of ${count}`, { exact: true }).waitFor();

    // Escape closes it, and Back and Forward agree.
    await page.keyboard.press("Escape");
    await nothingOpen(page, `${unread - 1} unread findings`);
    await page.goForward();
    await heading(page, "Finding 2").waitFor();
    await page.goBack();
    await nothingOpen(page, `${unread - 1} unread findings`);

    // Opening one far down leaves the list where it was; the next one too.
    await row(page, ids[30]!).scrollIntoViewIfNeeded();
    const top = await listTop(page);
    assert(top > 200, `The list was scrolled to ${top}`);
    await row(page, ids[30]!).getByRole("link").click();
    await heading(page, "Finding 31").waitFor();
    assert.equal(await listTop(page), top);
    await row(page, ids[29]!).getByRole("link").click();
    await heading(page, "Finding 30").waitFor();
    assert.equal(await listTop(page), top);
    await page.keyboard.press("j");
    assert(await heading(page, "Finding 30").isVisible());
    await page.reload();
    await heading(page, "Finding 30").waitFor();
    await ready(page).waitFor();
    await page.waitForFunction(
      (top) =>
        Math.abs(
          document.querySelector(".finding-inbox-list")!.scrollTop - top,
        ) <= 1,
      top,
    );
    // However many were opened, Back is the list.
    await page.goBack();
    await nothingOpen(page, `${unread - 1} unread findings`);

    // Stepping past the end of a page takes the list along.
    await row(page, ids[FINDINGS_PAGE - 1]!)
      .getByRole("link")
      .click();
    await heading(page, `Finding ${FINDINGS_PAGE}`).waitFor();
    await page.getByRole("button", { name: "Next finding" }).click();
    await heading(page, `Finding ${FINDINGS_PAGE + 1}`).waitFor();
    await row(page, ids[FINDINGS_PAGE]!)
      .and(page.locator("[data-selected]"))
      .waitFor();
    await page
      .getByText(`${FINDINGS_PAGE + 1} of ${count}`, { exact: true })
      .waitFor();
    await page.getByRole("button", { name: "Previous finding" }).click();
    await row(page, ids[FINDINGS_PAGE - 1]!)
      .and(page.locator("[data-selected]"))
      .waitFor();

    // Read from "Unread only", a finding stays in the list it was opened from.
    await page.locator("#findings-nav").click();
    await nothingOpen(page, `${unread - 1} unread findings`);
    await pickInFindingsMenu(page, "Unread only");
    await page.keyboard.press("Escape");
    await page.waitForFunction(
      (n) => document.querySelectorAll(".finding-list-row").length === n,
      unread - 1,
    );
    await row(page, ids[0]!).getByRole("link").click();
    await heading(page, "Finding 1").waitFor();
    await sidebarCount(page, unread - 2);
    const searched = page.waitForResponse((response) =>
      response.url().endsWith("/api/findings/search"),
    );
    await comeBack(page);
    await searched;
    await page.waitForTimeout(500);
    assert.equal(await page.locator(".finding-list-row").count(), unread - 1);
    await page.getByText(`1 of ${unread - 1}`, { exact: true }).waitFor();
    await page.screenshot({ path: `${app.output}/${label}-unread.png` });
    await page.keyboard.press("Escape");
    await nothingOpen(page, "1 unread finding");

    // Also after a reload.
    await row(page, ids[2]!).getByRole("link").click();
    await heading(page, "Finding 3").waitFor();
    await sidebarCount(page, 0);
    await page.reload();
    await heading(page, "Finding 3").waitFor();
    await row(page, ids[2]!).and(page.locator("[data-selected]")).waitFor();

    // A link opens the finding beside the list, in a tab that has none yet.
    const tab = await context.newPage();
    await tab.goto(`${origin}/#finding/${ids[7]}`);
    await heading(tab, "Finding 8").waitFor();
    await row(tab, ids[7]!).and(tab.locator("[data-selected]")).waitFor();
    await tab.close();

    // A new finding is counted without a reload.
    const fresh = await add("A new finding", 0, false);
    await comeBack(page);
    await sidebarCount(page, 1);
    await page.locator("#findings-nav").click();
    await nothingOpen(page, "1 unread finding");
    await row(page, fresh).getByRole("link").click();
    await heading(page, "A new finding").waitFor();
    await sidebarCount(page, 0);
    await page.keyboard.press("Escape");
    await nothingOpen(page, "No finding selected");

    // Too narrow for both: the list, then the finding.
    await page.setViewportSize({ width: 1023, height: 800 });
    await ready(page).waitFor();
    assert.equal(await page.locator(".finding-none").count(), 0);
    await row(page, ids[4]!).getByRole("link").click();
    await heading(page, "Finding 5").waitFor();
    assert.equal(await page.locator(".finding-list-row").count(), 0);
    await page.setViewportSize({ width: 1024, height: 800 });
    await row(page, ids[4]!).and(page.locator("[data-selected]")).waitFor();
    await context.close();
    console.log(`ok   ${label}`);
  }

  const { page, context } = await app.page(viewer, company, 1440, "dark");
  page.setDefaultTimeout(15_000);
  await page.goto(new URL("#findings", page.url()).toString());
  await ready(page).waitFor();
  await nothingOpen(page, "No finding selected");
  await sidebarCount(page, 0);
  assert.equal(await page.locator("[data-unread]").count(), 0);
  await context.close();
} finally {
  await app.close();
}
