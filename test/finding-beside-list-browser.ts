// Failure cases: opening a finding moves the list or leaves the finding's dot;
// the sidebar and the empty side disagree about how many are unread; a key that
// only moves through the list marks a finding read; a finding opened from
// "Unread only" vanishes from it; stepping past a page leaves the list behind;
// a row under the pointer hides its state; a filter, sort or page chosen beside
// a finding is lost on Back or Escape; a page chosen while the list loads is
// replaced by the list; a finding that arrives takes the focus from a menu opened meanwhile;
// joining a shared queue shows the person's own list;
// a refresh or a resize closes a dialog and drops what was typed in it;
// a new finding is not counted until a reload; a view-only member, who cannot
// save what they read, is told everything is unread; a narrow screen shows both.
// Built dashboard, real handlers and PostgreSQL; only sign-in is synthetic.
// Evidence: test-results/enterprise/finding-beside-list-browser.
import { readable } from "./solid-contrast.ts";
import {
  releaseCases,
  releaseShare,
  testParts,
} from "../scripts/test-cases.mjs";
import "./clerk-accounts.ts";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { Page, Request } from "playwright";
import { enterpriseBrowser } from "./enterprise-browser.ts";
import { enterpriseFixture } from "./enterprise-fixture.ts";
import {
  checkRowEdges,
  openFindingsMenu,
  openFindingsSubmenu,
  pickInFindingMenu,
  pickInFindingsMenu,
} from "./findings-page.ts";
import { FINDINGS_PAGE } from "../web/finding-list-page.ts";

const chosenParts = testParts("test/finding-beside-list-browser.ts");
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
      severity: /^Finding (11|40)$/.test(title) ? "low" : "high",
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
/** A page whose next change of address is announced only when asked for. */
type Late = Window & { late?: boolean; announce?: () => void };
/** Keeps one kind of request waiting until the returned function is called. */
async function hold(page: Page, url: string) {
  let release = () => {};
  const held = new Promise<void>((resolve) => (release = resolve));
  await page.route(url, async (route) => {
    await held;
    await route.fallback();
  });
  return release;
}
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
    if (!chosenParts.has(label)) continue;
    const { page, context } = await app.page(
      user,
      workspace,
      1440,
      workspace ? "light" : "dark",
    );
    page.setDefaultTimeout(15_000);
    // Older browsers have no Navigation API.
    if (workspace)
      await context.addInitScript(() =>
        Object.defineProperty(window, "navigation", { value: undefined }),
      );
    const { origin } = new URL(page.url());
    await page.goto(`${origin}/#findings`);
    await page.reload();
    assert.equal(
      await page.evaluate(() => "navigation" in window && !!window.navigation),
      !workspace,
    );
    await ready(page).waitFor();

    if (await page.evaluate(() => !!window.navigation)) {
      await page.getByRole("button", { name: "Next page" }).click();
      await row(page, ids[FINDINGS_PAGE]!).waitFor();
      await page.locator("#runs-nav").click();
      await heading(page, "Runs").waitFor();
      await page.goBack();
      await row(page, ids[FINDINGS_PAGE]!).waitFor();
      await page.getByRole("button", { name: "Previous page" }).click();
      await row(page, ids[0]!).waitFor();
    }

    // The list and the finding beside it share one read of the team. This
    // finding is read already, so the counts below stay the same.
    {
      const tab = await context.newPage();
      const team = "**/api/findings/team?*";
      let teamReads = 0;
      let answer!: () => void;
      const held = new Promise<void>((resolve) => {
        answer = resolve;
      });
      await tab.route(team, async (route) => {
        teamReads++;
        await held;
        await route.fallback();
      });
      await tab.goto(origin + "/#finding/" + ids[unread]);
      await heading(tab, "Finding " + (unread + 1)).waitFor();
      await ready(tab).waitFor();
      await tab.waitForTimeout(300);
      answer();
      await tab.waitForLoadState("networkidle");
      assert.equal(teamReads, 1, `${label}: the team is read once`);
      await tab.close();
    }

    // Another tab reads the last item on page two while the list is away.
    if (!workspace) {
      const changed = ids.slice(unread, FINDINGS_PAGE + 1);
      const saved = (
        await f.pool.query(
          "SELECT id,data->'readBy' AS readers FROM lux_records WHERE id=ANY($1::uuid[])",
          [changed],
        )
      ).rows;
      await f.pool.query(
        "UPDATE lux_records SET data=data-'readBy' WHERE id=ANY($1::uuid[])",
        [changed],
      );
      await page.goto("about:blank");
      await page.goto(origin + "/#findings?unreadOnly=true&snooze=all");
      await ready(page).waitFor();
      await page.getByRole("button", { name: "Next page" }).click();
      const last = ids[FINDINGS_PAGE]!;
      await row(page, last).waitFor();
      await page.locator("#runs-nav").click();
      await heading(page, "Runs").waitFor();
      const second = await context.newPage();
      await second.goto(origin + "/#finding/" + last);
      await heading(second, "Finding " + (FINDINGS_PAGE + 1)).waitFor();
      await sidebarCount(second, FINDINGS_PAGE);
      assert.ok(await readBy(last, user));
      await second.close();
      await page.goBack();
      await row(page, ids[0]!).waitFor();
      assert.equal(
        await page.locator(".finding-list-row").count(),
        FINDINGS_PAGE,
      );
      // The sidebar also searches on return, asking for one row to get the
      // unread count. Only the list fetches a full page.
      const listSearch = (request: Request) =>
        request.url().endsWith("/api/findings/search") &&
        request.postDataJSON().pageSize === FINDINGS_PAGE;
      const searches: number[] = [];
      page.on("request", (request) => {
        if (listSearch(request)) searches.push(request.postDataJSON().page);
      });
      const reopenLast = async (width: number) => {
        await page.goto("about:blank");
        await page.setViewportSize({ width, height: 844 });
        await f.pool.query(
          "UPDATE lux_records SET data=data-'readBy' WHERE id=$1",
          [last],
        );
        await page.goto(origin + "/#findings?unreadOnly=true&snooze=all");
        await ready(page).waitFor();
        await page.getByRole("button", { name: "Next page" }).click();
        await row(page, last).waitFor();
        searches.length = 0;
      };
      // A selection on the page that disappeared must not act on a hidden row.
      await reopenLast(1440);
      await pickInFindingsMenu(page, "Select findings");
      await page
        .getByLabel("Select Finding " + (FINDINGS_PAGE + 1), { exact: true })
        .check();
      const bulk = page.getByRole("region", { name: "Selected findings" });
      await bulk.getByText("1 selected", { exact: true }).waitFor();
      const reader = await context.newPage();
      await reader.goto(origin + "/#finding/" + last);
      await sidebarCount(reader, FINDINGS_PAGE);
      assert.ok(await readBy(last, user));
      await reader.close();
      await comeBack(page);
      await row(page, ids[0]!).waitFor();
      assert.equal(
        await bulk.count(),
        0,
        "Bulk actions cannot target a hidden row",
      );
      assert.deepEqual(searches, [2, 1]);

      // An open finding stays on its page even though reading it dropped it
      // from the search results. Returning to the tab must not move the list.
      await reopenLast(1440);
      await row(page, last).getByRole("link").click();
      await heading(page, "Finding " + (FINDINGS_PAGE + 1)).waitFor();
      await sidebarCount(page, FINDINGS_PAGE);
      searches.length = 0;
      const refreshed = page.waitForResponse((response) =>
        listSearch(response.request()),
      );
      await comeBack(page);
      await refreshed;
      await page.waitForTimeout(500);
      assert.deepEqual(
        searches,
        [2],
        "Refresh stays on the open finding's page",
      );
      await row(page, last).waitFor();
      assert.equal(await page.locator(".finding-list-row").count(), 1);

      const previous = page.getByRole("button", { name: "Previous page" });
      const range = page.locator('[data-slot="pagination-info"]');
      await page.keyboard.press("Escape");
      await row(page, last).waitFor();
      assert.equal(await range.innerText(), "");
      await previous.click();
      await row(page, ids[0]!).waitFor();
      await reopenLast(1440);
      await row(page, last).getByRole("link").click();
      await heading(page, "Finding " + (FINDINGS_PAGE + 1)).waitFor();
      await sidebarCount(page, FINDINGS_PAGE);

      // Keep the detail request pending through the first search. The list
      // must not keep requesting pages one and two while it waits.
      const resume = await hold(page, "**/api/findings/" + last + "/queue");
      searches.length = 0;
      const reloaded = page.waitForResponse((response) =>
        listSearch(response.request()),
      );
      try {
        await page.reload();
        await reloaded;
        await page.waitForTimeout(500);
        assert.deepEqual(searches, [2], "One search while detail is pending");
        assert.ok(await previous.isEnabled());
        assert.equal(await range.innerText(), "");
      } finally {
        resume();
      }
      await heading(page, "Finding " + (FINDINGS_PAGE + 1)).waitFor();
      await row(page, last).waitFor();
      assert.equal(await page.locator(".finding-list-row").count(), 1);
      assert.deepEqual(searches, [2], "The kept row belongs to page two");

      // Choosing Previous overrides the saved position even when a late
      // response arrives or the detail cannot load at all.
      const detail = "**/api/findings/" + last + "/queue";
      for (const failure of [false, true]) {
        await reopenLast(1440);
        await row(page, last).getByRole("link").click();
        await heading(page, "Finding " + (FINDINGS_PAGE + 1)).waitFor();
        await sidebarCount(page, FINDINGS_PAGE);
        searches.length = 0;
        const requested = page.waitForRequest(detail);
        const answered = page.waitForResponse(detail);
        if (failure)
          await page.route(detail, (route) =>
            route.fulfill({ status: 503, json: { error: "Unavailable" } }),
          );
        const release = failure ? undefined : await hold(page, detail);
        try {
          await page.reload();
          await requested;
          if (failure) assert.equal((await answered).status(), 503);
          await previous.waitFor();
          assert.equal(await page.locator(".finding-list-row").count(), 0);
          await previous.click();
          await row(page, ids[0]!).waitFor();
        } finally {
          release?.();
        }
        // Removing a handler during fallback can send the request past
        // the fixture before it answers.
        const response = await answered;
        assert.equal(response.status(), failure ? 503 : 200);
        await response.finished();
        await page.unroute(detail);
        if (!failure)
          await heading(page, "Finding " + (FINDINGS_PAGE + 1)).waitFor();
        await page.waitForTimeout(500);
        assert.deepEqual(searches, [2, 1]);
        assert.equal(
          await page.locator(".finding-list-row").count(),
          FINDINGS_PAGE,
        );
      }

      // A phone has no adjacent finding. Back should now show the last real page.
      await reopenLast(390);
      const marked = page.waitForResponse("**/api/findings/" + last + "/read");
      await row(page, last).getByRole("link").click();
      await heading(page, "Finding " + (FINDINGS_PAGE + 1)).waitFor();
      await marked;
      assert.equal(await page.locator(".finding-list-row").count(), 0);
      assert.ok(await readBy(last, user));
      searches.length = 0;
      await page.goBack();
      await row(page, ids[0]!).waitFor();
      assert.deepEqual(searches, [2, 1]);
      await page.setViewportSize({ width: 1440, height: 960 });
      await f.pool.query(
        "UPDATE lux_records SET data=jsonb_set(data,'{readBy}',saved.readers) FROM jsonb_to_recordset($1::jsonb) saved(id uuid,readers jsonb) WHERE lux_records.id=saved.id",
        [JSON.stringify(saved)],
      );
      await page.goto("about:blank");
      await page.goto(origin + "/#findings");
      await ready(page).waitFor();
    }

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

    // Under the pointer a row swaps its age for its menu. Its state stays, and
    // nothing moves.
    const parts = () =>
      row(page, ids[4]!).evaluate((element) =>
        ["title a", "state svg", "facts", "age", "more"].map((part) => {
          const found = element.querySelector(`.finding-list-${part}`)!;
          const { x, y, width, height } = found.getBoundingClientRect();
          const style = getComputedStyle(found);
          return {
            part,
            box: { x, y, width, height },
            seen: style.visibility === "visible" && style.opacity !== "0",
          };
        }),
      );
    const seen = (all: Awaited<ReturnType<typeof parts>>) =>
      all.filter((item) => item.seen).map((item) => item.part);
    await page.mouse.move(0, 0);
    const still = await parts();
    assert.deepEqual(seen(still), ["title a", "state svg", "facts", "age"]);
    await row(page, ids[4]!).hover();
    // As drawn: before the next frame, styles that use :has() can be old.
    await page.evaluate(
      () =>
        new Promise((drawn) =>
          requestAnimationFrame(() => requestAnimationFrame(drawn)),
        ),
    );
    const hovered = await parts();
    assert.deepEqual(seen(hovered), ["title a", "state svg", "facts", "more"]);
    assert.deepEqual(
      hovered.map((item) => item.box),
      still.map((item) => item.box),
    );
    const [state, more] = [hovered[1]!.box, hovered[4]!.box];
    assert(
      state.y + state.height <= more.y,
      `The menu covers the state: ${JSON.stringify({ state, more })}`,
    );
    if (label === "personal")
      await page.screenshot({ path: `${app.output}/hover.png` });
    await page.mouse.move(0, 0);

    // Keys move through the list and mark nothing read. Enter opens.
    await page.keyboard.press("j");
    await page.keyboard.press("j");
    await page.keyboard.press("k");
    await page.keyboard.press("j");
    assert.match(page.url(), /#findings$/);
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

    // What changes in the list beside a finding is what Back and Escape show,
    // also when the finding was reloaded in between.
    const listed = () =>
      page.locator(".finding-list-row").evaluateAll((all) => ({
        first: (all[0] as HTMLElement | undefined)?.dataset.findingId,
        count: all.length,
      }));
    const chips = () => page.locator(".finding-chip").allInnerTexts();
    const settle = async (rows: number, names: string[]) => {
      await page.waitForFunction(
        ([rows, names]) =>
          document.querySelectorAll(".finding-list-row").length === rows &&
          [...document.querySelectorAll(".finding-chip")]
            .map((chip) => chip.textContent)
            .join() === names.join(),
        [rows, names] as const,
      );
    };
    const total = count + 1;
    const choose = async (menu: RegExp, name: string) => {
      await openFindingsMenu(page);
      await openFindingsSubmenu(page, menu);
      await page.getByRole("menuitemradio", { name, exact: true }).click();
      // One Escape for each open menu: one more would close the finding.
      const menus = page.locator('[role="menu"]:not([data-closed])');
      for (let open; (open = await menus.count());) {
        await page.keyboard.press("Escape");
        await page.waitForFunction(
          (open) =>
            document.querySelectorAll('[role="menu"]:not([data-closed])')
              .length < open,
          open,
        );
      }
      await page.getByRole("menu").first().waitFor({ state: "detached" });
    };
    const removeChip = (name: RegExp) =>
      page.getByRole("button", { name }).click();
    const steps: [string, string, () => Promise<unknown>, number, string[]][] =
      [
        [
          "adding a filter",
          "#findings?search=Finding+1",
          () => choose(/^Severity/, "Low"),
          1,
          ["All findings", "“Finding 1”", "Low"],
        ],
        [
          "removing a filter",
          "#findings?search=Finding+1&severity=low",
          () => removeChip(/^Remove severity/),
          11,
          ["All findings", "“Finding 1”"],
        ],
        [
          "removing the search",
          "#findings?search=Finding+1&severity=low",
          () => removeChip(/^Clear search/),
          2,
          ["All findings", "Low"],
        ],
        [
          "changing the sort",
          "#findings?search=Finding+1",
          async () => {
            await choose(/^Sort/, "Oldest first");
            // The same rows, so only their order says they have arrived.
            await page
              .locator(".finding-list-row")
              .first()
              .and(row(page, ids[18]!))
              .waitFor();
          },
          11,
          ["All findings", "“Finding 1”", "Oldest first"],
        ],
        [
          "changing the page",
          "#findings?snooze=all",
          () => page.getByRole("button", { name: "Next page" }).click(),
          total - FINDINGS_PAGE,
          ["All findings"],
        ],
      ];
    for (const [name, address, change, rows, names] of releaseShare(
      steps,
      workspace ? 1 : 0,
    ))
      for (const [reload, leave] of releaseShare(
        releaseCases([false, true], ["Back", "Escape"]),
        workspace ? 1 : 0,
      )) {
        const at = `${label}: ${name}, ${reload ? "reload, " : ""}${leave}`;
        await page.goto("about:blank");
        await page.goto(`${origin}/${address}`);
        await ready(page).waitFor();
        await row(page, ids[10]!).getByRole("link").click();
        await page.locator(".queue-detail-card h1").waitFor();
        await change();
        await settle(rows, names).catch(async () =>
          assert.fail(
            `${at}: ${JSON.stringify([await listed(), await chips()])}`,
          ),
        );
        const before = await listed();
        if (reload) {
          await page.reload();
          await page.locator(".queue-detail-card h1").waitFor();
          await settle(rows, names);
        }
        if (leave === "Back") await page.goBack();
        else await page.keyboard.press("Escape");
        await page.locator(".finding-none").waitFor();
        // Long enough for a list with the old filters to arrive.
        await page.waitForTimeout(400);
        assert.deepEqual(await chips(), names, at);
        assert.deepEqual(await listed(), before, at);
        // Its address says the same.
        await page.reload();
        await settle(rows, names).catch(() => assert.fail(`${at}: address`));
      }

    // A finding that arrives takes the focus, unless someone went on: then the
    // menu they opened in the list stays.
    await page.goto("about:blank");
    await page.goto(`${origin}/#findings`);
    await ready(page).waitFor();
    for (const wentOn of [false, true]) {
      const id = ids[wentOn ? 8 : 6]!;
      const name = `Finding ${wentOn ? 9 : 7}`;
      const release = await hold(page, `**/api/findings/${id}/queue`);
      await row(page, id).getByRole("link").click();
      await page.waitForURL(`**/#finding/${id}`);
      const menu = wentOn ? await openFindingsMenu(page) : undefined;
      release();
      const title = page.locator("[data-finding-title]");
      await title.and(heading(page, name)).waitFor();
      if (!menu)
        await page.waitForFunction(() =>
          document.activeElement?.matches("[data-finding-title]"),
        );
      else {
        await page.waitForTimeout(300);
        assert(await menu.isVisible(), `${label}: the menu closed by itself`);
        assert(
          await menu.evaluate((menu) => menu.contains(document.activeElement)),
          `${label}: the finding took the focus from the menu`,
        );
        await page.keyboard.press("Escape");
      }
    }

    // What someone is typing about a finding stays through a refresh, a saved
    // tag, and a window that gets too narrow for the list and wide again.
    const resize = async () => {
      for (const width of [1000, 1440]) {
        await page.setViewportSize({ width, height: 900 });
        await page.waitForFunction(
          (wide) => !!document.querySelector(".finding-list-pane") === wide,
          width === 1440,
        );
      }
    };
    const refreshed = async () => {
      // The finding is read again once it is half a minute old.
      await page.evaluate(() => {
        const now = Date.now.bind(Date);
        Date.now = () => now() + 31_000;
      });
      const read = page.waitForResponse((response) =>
        response.url().endsWith(`/api/findings/${ids[8]}/queue`),
      );
      await comeBack(page);
      await read;
    };
    for (const [entry, field] of releaseShare(
      [
        ["Priority, assignee and tags", "Add tag"],
        ["Add note", "Note"],
      ] as const,
      workspace ? 1 : 0,
    )) {
      await pickInFindingMenu(page, entry);
      const input = page.getByRole("dialog").getByLabel(field, { exact: true });
      if (field === "Add tag") {
        await input.fill("checkout-v2");
        await input.press("Enter");
        await page
          .getByRole("button", { name: "Remove tag checkout-v2", exact: true })
          .waitFor();
      }
      await input.fill("Half a thought");
      for (const change of [refreshed, resize]) {
        await change();
        await page.waitForTimeout(200);
        assert.equal(
          (await input.count()) && (await input.inputValue()),
          "Half a thought",
          `${label}: ${entry} after ${change.name}`,
        );
      }
      await page.goto("about:blank");
      await page.goto(`${origin}/#finding/${ids[8]}`);
      await heading(page, "Finding 9").waitFor();
    }

    // A refused note keeps its draft and its submit button. Retry and Escape
    // return to the control that opened the dialog.
    for (const width of releaseShare([390, 1440], workspace ? 1 : 0)) {
      await page.setViewportSize({ width, height: 900 });
      const id = ids[width === 390 ? 8 : 9]!;
      await page.goto(`${origin}/#finding/${id}`);
      await heading(page, width === 390 ? "Finding 9" : "Finding 10").waitFor();
      await pickInFindingMenu(page, "Add note");
      const dialog = page.getByRole("dialog");
      const note = dialog.getByLabel("Note", { exact: true });
      await note.fill("Check the address");
      const save = dialog.getByRole("button", { name: "Save note" });
      const url = `**/api/findings/${id}/queue`;
      await page.route(url, (route) =>
        route.request().method() === "PUT"
          ? route.fulfill({ status: 409, json: { error: "Try again." } })
          : route.fallback(),
      );
      await save.press("Enter");
      await dialog.getByRole("alert").waitFor();
      await save.and(page.locator(":enabled:focus")).waitFor();
      assert.equal(await note.inputValue(), "Check the address");
      await page.unroute(url);
      await page.keyboard.press("Enter");
      await dialog.waitFor({ state: "hidden" });
      await page
        .getByRole("button", { name: "More actions", exact: true })
        .and(page.locator(":focus"))
        .waitFor();
      const edit = page.getByRole("button", { name: "Edit note" });
      await edit.press("Enter");
      await note.waitFor();
      await page.keyboard.press("Escape");
      await dialog.waitFor({ state: "hidden" });
      await edit.and(page.locator(":focus")).waitFor();
    }

    // A page chosen while the list loads opens, also when the browser is slow
    // to announce the new address and the list becomes ready in between.
    await page.addInitScript(() => {
      window.addEventListener("hashchange", (event) => {
        const page = window as Late;
        if (!page.late) return;
        page.late = false;
        event.stopImmediatePropagation();
        const { oldURL, newURL } = event;
        page.announce = () =>
          window.dispatchEvent(
            new HashChangeEvent("hashchange", { oldURL, newURL }),
          );
      });
    });
    for (const [width, target] of releaseShare(
      releaseCases([1440, 390], ["runs", "workspace/general"]),
      workspace ? 1 : 0,
    )) {
      await page.setViewportSize({ width, height: 844 });
      await page.goto("about:blank");
      const release = await hold(page, "**/api/findings/workspaces");
      await page.goto(`${origin}/#findings`);
      await page.getByRole("button", { name: /^Filter and view/ }).waitFor();
      await page.evaluate((target) => {
        (window as Late).late = true;
        window.location.hash = target;
      }, target);
      await page.waitForFunction(() => (window as Late).announce);
      release();
      await ready(page).waitFor();
      assert.equal(
        new URL(page.url()).hash,
        `#${target}`,
        `${label}: ${target} at ${width}`,
      );
      await page.evaluate(() => (window as Late).announce!());
      await page.locator(".finding-inbox").waitFor({ state: "detached" });
      if (target === "workspace/general") {
        const section = workspace ? "members" : "general";
        await page
          .locator(`.workspace-settings-content[data-section="${section}"]`)
          .waitFor();
      }
      assert.equal(new URL(page.url()).hash, `#${target}`);
    }
    await page.setViewportSize({ width: 1440, height: 900 });

    // The list is read again while the next finding, on its next page, opens.
    await page.goto("about:blank");
    await page.goto(`${origin}/#findings`);
    await ready(page).waitFor();
    await page.locator(".finding-list-title a").last().click();
    const place = (value: number) =>
      page.locator(".finding-place").getByText(new RegExp(`^${value} of `));
    await place(FINDINGS_PAGE).waitFor();
    await page.evaluate(() => {
      (window as Late).late = true;
      (window as Late).announce = undefined;
    });
    await page.getByRole("button", { name: "Next finding" }).click();
    await page.waitForFunction(() => (window as Late).announce);
    const again = page.waitForResponse("**/api/findings/search");
    await comeBack(page);
    await again;
    await page.waitForTimeout(500);
    await page.evaluate(() => (window as Late).announce!());
    await place(FINDINGS_PAGE + 1)
      .waitFor()
      .catch(() => assert.fail(`${label}: the list stayed on its first page`));

    // Too narrow for both: the list, then the finding.
    await page.goto("about:blank");
    await page.goto(`${origin}/#findings`);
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

  if (chosenParts.has("drafts")) {
    // A refresh drops checked rows from a draft, but a submitted change
    // keeps its own list of failures even if they leave the unread list.
    for (const [user, workspace, { add }, width] of [
      [owner, "", personal, 1440],
      [operator, company, shared, 390],
    ] as const) {
      const first = await add("Cart total", 0, false);
      const second = await add("Cart link", 0, false);
      const third = await add("Cart quantity", 0, false);
      const { page, context } = await app.page(user, workspace, width, "light");
      const origin = new URL(page.url()).origin;
      await page.goto("about:blank");
      await page.goto(origin + "/#findings?unreadOnly=true&snooze=all");
      await row(page, first).waitFor();
      const readElsewhere = async (id: string) => {
        const reader = await context.newPage();
        const read = reader.waitForResponse(
          (r) => r.url().endsWith("/" + id + "/read") && r.ok(),
        );
        await reader.goto(origin + "/#finding/" + id);
        await read;
        await reader.close();
        await comeBack(page);
        await row(page, id).waitFor({ state: "detached" });
      };
      await pickInFindingsMenu(page, "Select findings");
      for (const title of ["Cart total", "Cart link", "Cart quantity"])
        await page.getByLabel("Select " + title, { exact: true }).check();
      const bulk = page.getByRole("region", { name: "Selected findings" });
      await readable(
        bulk.getByRole("button", { name: "Mark read", exact: true }),
      );
      await bulk.getByRole("button", { name: "Priority" }).click();
      const dialog = page.getByRole("dialog");
      const priority = dialog.getByLabel("Priority", { exact: true });
      await priority.click();
      await page.getByRole("option", { name: "Urgent", exact: true }).click();
      await readElsewhere(first);
      assert.match(await priority.innerText(), /Urgent/);
      assert.equal(
        await page.locator(".finding-inbox-bulk span").first().innerText(),
        "2 selected",
      );
      const writes: string[] = [];
      let release = () => {};
      const promise = new Promise<void>((resolve) => (release = resolve));
      await page.route("**/api/findings/*/queue", async (route) => {
        // A finding read from its link in the list is not one of the saves.
        if (route.request().method() === "GET") return route.fallback();
        const id = new URL(route.request().url()).pathname.split("/").at(-2)!;
        writes.push(id);
        assert.equal(route.request().postDataJSON().priority, "urgent");
        if (
          id === third &&
          writes.filter((value) => value === id).length === 1
        ) {
          await promise;
          await route.fulfill({ status: 409, json: { error: "Try again." } });
        } else await route.fallback();
      });
      const blocked = page.waitForRequest((r) =>
        r.url().endsWith("/" + third + "/queue"),
      );
      await dialog.getByRole("button", { name: "Save changes" }).click();
      await blocked;
      try {
        await readElsewhere(third);
        await dialog.getByText("Saving…").waitFor();
        assert.match(await priority.innerText(), /Urgent/);
      } finally {
        release();
      }
      const retry = dialog.getByRole("button", { name: "Retry failed" });
      await retry.waitFor();
      assert.match(await priority.innerText(), /Urgent/);
      await dialog.getByText("1 finding is no longer in this list.").waitFor();
      await retry.click();
      await dialog.waitFor({ state: "detached" });
      assert.deepEqual(writes, [second, third, third]);

      // If the last row leaves an unsaved draft, the bulk trigger disappears.
      // The filter button is the same fallback as when closing the dialog.
      await page.getByLabel("Select Cart link", { exact: true }).check();
      await bulk.getByRole("button", { name: "Assign" }).click();
      await dialog.getByLabel("Assignee", { exact: true }).click();
      await page
        .getByRole("option", { name: "Unassigned", exact: true })
        .click();
      await readElsewhere(second);
      await dialog.waitFor({ state: "detached" });
      await page
        .getByRole("button", { name: /^Filter and view/ })
        .and(page.locator(":focus"))
        .waitFor();
      assert.deepEqual(writes, [second, third, third]);
      await context.close();
    }

    // Someone new accepts an invitation to a shared queue, and the answer comes
    // after their own empty list. They see the queue, also after a reload. Had
    // they opened another page by then, they stay there.
    for (const wentOn of [false, true]) {
      const guest = `user_guest_${wentOn}_${suffix}`;
      const invited = await f.call(
        owner,
        "/findings/team/invites",
        "POST",
        { email: `${guest}@example.test`, role: "member" },
        "",
      );
      assert.equal(invited.status, 201, JSON.stringify(invited.data));
      const { page, context } = await app.page(guest, "", 1440, "dark");
      page.setDefaultTimeout(15_000);
      const { origin } = new URL(page.url());
      const release = await hold(page, "**/api/findings/team/invites/accept");
      await page.goto("about:blank");
      await page.goto(
        `${origin}/?findingInvite=${new URL(invited.data.inviteUrl).searchParams.get("token")}#findings`,
      );
      await page.locator(`[data-inbox-ready="true"]`).waitFor();
      if (wentOn) await page.locator("#runs-nav").click();
      release();
      await page.getByText("You joined the finding queue.").waitFor();
      if (wentOn) assert.equal(new URL(page.url()).hash, "#runs");
      else
        for (const reload of [false, true]) {
          if (reload) await page.reload();
          await row(page, personal.ids[4]!).waitFor();
          assert.match(
            decodeURIComponent(page.url()),
            new RegExp(`workspaceOwner=clerk:${owner}`),
          );
        }
      await context.close();
      console.log(`ok   invitation, ${wentOn ? "on another page" : "waiting"}`);
    }

    const { page, context } = await app.page(viewer, company, 1440, "dark");
    page.setDefaultTimeout(15_000);
    await page.goto(new URL("#findings", page.url()).toString());
    await ready(page).waitFor();
    await nothingOpen(page, "No finding selected");
    await sidebarCount(page, 0);
    assert.equal(await page.locator("[data-unread]").count(), 0);
    await context.close();
  }
  if (chosenParts.has("pages")) {
    // Moving onto page two does not mean leaving the filtered list.
    for (const [user, workspace, { add }, width, arriving, leaving] of [
      [owner, "", personal, 1440, 1, false],
      [operator, company, shared, 390, 0, true],
      [operator, company, shared, 1440, 2, true],
      [owner, "", personal, 390, 1, true],
    ] as const) {
      const term = "Basket" + width + arriving;
      const ids = [];
      for (let i = 0; i <= FINDINGS_PAGE; i++)
        ids.push(await add(term + " " + i, i + 2, false));
      const { page, context } = await app.page(user, workspace, width, "light");
      try {
        // When a different finding leaves 51 unread results, the chosen
        // finding moves to page one and stays selected.
        const url = new URL(
          "/#findings?search=" + term + "&unreadOnly=true",
          page.url(),
        ).href;
        await page.goto(url);
        await row(page, ids[0]!).waitFor();
        await page.getByRole("button", { name: "Next page" }).click();
        await row(page, ids[FINDINGS_PAGE]!).waitFor();
        await pickInFindingsMenu(page, "Select findings");
        const chosen = page.getByLabel("Select " + term + " " + FINDINGS_PAGE, {
          exact: true,
        });
        await chosen.check();
        const selected = page
          .getByRole("region", { name: "Selected findings" })
          .getByText("1 selected", { exact: true });
        await selected.waitFor();
        const read = await f.call(
          user,
          "/findings/" + ids[0] + "/read",
          "PUT",
          {},
          workspace || undefined,
        );
        assert.equal(read.status, 200);
        const searches: number[] = [];
        const recordPage = (request: Request) => {
          if (
            request.url().endsWith("/api/findings/search") &&
            request.postDataJSON().pageSize === FINDINGS_PAGE
          )
            searches.push(request.postDataJSON().page);
        };
        page.on("request", recordPage);
        await comeBack(page);
        await row(page, ids[1]!).waitFor();
        assert(await chosen.isChecked());
        await selected.waitFor();
        page.off("request", recordPage);
        assert.deepEqual(searches, [2, 1]);

        await page.goto("about:blank");
        await f.pool.query(
          "UPDATE lux_records SET data=data-'readBy' WHERE id=$1",
          [ids[0]],
        );
        for (let i = ids.length; i < count; i++)
          ids.push(await add(term + " " + i, i + 2, false));
        await page.goto(url);
        const last = ids[FINDINGS_PAGE - 1]!;
        await row(page, last).waitFor();
        await pickInFindingsMenu(page, "Select findings");
        await page
          .getByRole("button", { name: "Select page", exact: true })
          .click();
        const bulk = page.getByRole("region", { name: "Selected findings" });
        await bulk.getByRole("button", { name: "Priority" }).click();
        const dialog = page.getByRole("dialog");
        await dialog.getByLabel("Priority", { exact: true }).click();
        await page.getByRole("option", { name: "Urgent", exact: true }).click();
        for (let i = 0; i < arriving; i++)
          await add(term + " added " + i, i, false);
        if (leaving) {
          const read = await f.call(
            user,
            "/findings/" + ids[0] + "/read",
            "PUT",
            {},
            workspace || undefined,
          );
          assert.equal(read.status, 200);
        }
        await comeBack(page);
        await row(page, leaving ? ids[0]! : last).waitFor({
          state: "detached",
        });
        const expected = ids.slice(leaving ? 1 : 0, FINDINGS_PAGE);
        assert.equal(
          await page.locator(".finding-inbox-bulk span").first().innerText(),
          expected.length + " selected",
        );
        await dialog
          .getByText(expected.length + " selected", { exact: true })
          .waitFor();
        const writes: string[] = [];
        await page.route("**/api/findings/*/queue", async (route) => {
          // A finding read from its link in the list is not one of the saves.
          if (route.request().method() === "GET") return route.fallback();
          const id = new URL(route.request().url()).pathname.split("/").at(-2)!;
          assert.equal(route.request().postDataJSON().priority, "urgent");
          const fail =
            arriving === 1 && !leaving && id === last && !writes.includes(id);
          writes.push(id);
          if (fail)
            await route.fulfill({ status: 409, json: { error: "Try again." } });
          else await route.fallback();
        });
        const refreshed = page.waitForResponse(
          (r) => r.url().endsWith("/findings/search") && r.ok(),
        );
        await dialog.getByRole("button", { name: "Save changes" }).click();
        await (await refreshed).finished();
        if (arriving === 1 && !leaving) {
          const retry = dialog.getByRole("button", { name: "Retry failed" });
          await retry.waitFor();
          assert.deepEqual(writes, expected);
          await dialog.getByText("1 selected", { exact: true }).waitFor();
          await page.evaluate(
            () =>
              new Promise<void>((resolve) =>
                requestAnimationFrame(() =>
                  requestAnimationFrame(() => resolve()),
                ),
              ),
          );
          assert.equal(
            await dialog.getByText(/no longer in this list/).count(),
            0,
          );
          await retry.click();
          expected.push(last);
        }
        await dialog.waitFor({ state: "detached" });
        assert.deepEqual(writes, expected);
        const saved = await f.pool.query(
          "SELECT id FROM lux_records WHERE owner=$1 AND kind='finding' AND id=ANY($2::uuid[]) AND data->>'priority'='urgent'",
          [workspace || "clerk:" + owner, ids],
        );
        assert.deepEqual(
          new Set(saved.rows.map((record) => record.id)),
          new Set(expected),
        );
      } finally {
        await context.unrouteAll({ behavior: "ignoreErrors" });
        await context.close();
      }
    }
  }
} finally {
  await app.close();
}
