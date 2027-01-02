// Shared steps for the findings list in browser tests.
import assert from "node:assert/strict";
import type { Locator, Page } from "playwright";

/** Opens the list's one menu, which holds every filter and list action. */
export async function openFindingsMenu(page: Page) {
  await page.getByRole("button", { name: /^Filter and view/ }).click();
  const menu = page.getByRole("menu").first();
  await menu.waitFor();
  return menu;
}

/** Picks one entry of that menu. */
export async function pickInFindingsMenu(page: Page, name: string) {
  const menu = await openFindingsMenu(page);
  await menu
    .locator(
      '[role="menuitem"], [role="menuitemradio"], [role="menuitemcheckbox"]',
    )
    .filter({ hasText: new RegExp(`^${name}`) })
    .first()
    .click();
}

/** Opens one of the menus inside that menu. */
export async function openFindingsSubmenu(page: Page, name: RegExp) {
  const item = page.getByRole("menuitem", { name });
  const opened = page.locator('[role="menuitem"][aria-expanded="true"]');
  await item.hover();
  const box = (await item.boundingBox())!;
  // The menu ignores the first movement after it opens, and waits again when
  // the list behind it reloads. A hand keeps moving, so the pointer does too.
  for (let move = 1; move <= 20 && !(await opened.count()); move++) {
    await page.mouse.move(
      box.x + box.width / 2 + (move % 2) * 6,
      box.y + box.height / 2,
    );
    await page.waitForTimeout(200);
  }
  await opened.waitFor();
}

/** Picks one entry of a row's own menu, which appears on the row. */
export async function pickInRowMenu(page: Page, row: Locator, name: string) {
  await row.hover();
  await row.getByRole("button", { name: /^Actions for/ }).click();
  await page.getByRole("menuitem", { name, exact: true }).click();
}

/** Picks one entry of the open finding's "More actions" menu. */
export async function pickInFindingMenu(page: Page, name: string | RegExp) {
  await page.getByRole("button", { name: "More actions", exact: true }).click();
  await page
    .getByRole("menuitem", { name, exact: typeof name === "string" })
    .click();
}

/** Where each row's title and second line start, from the row's left edge. */
export const rowEdges = (page: Page) =>
  // A resize can replace the list with placeholder rows between browser calls.
  // Resolve the loaded list and measure all its rows in the same call.
  page.locator("ul.finding-list").evaluate((list) =>
    Array.from(list.querySelectorAll(".finding-list-row"), (row) => {
      const left = (selector: string) => {
        const box = row.querySelector(selector)!.getBoundingClientRect();
        return Math.round((box.left - row.getBoundingClientRect().left) * 10);
      };
      return {
        unread: row.hasAttribute("data-unread"),
        gap: (() => {
          const dot = row.querySelector(".finding-list-dot > .unread-dot");
          const title = row.querySelector(".finding-list-title a");
          return dot && title
            ? title.getBoundingClientRect().left -
                dot.getBoundingClientRect().right
            : undefined;
        })(),
        title: left(".finding-list-title a"),
        facts: left(".finding-list-facts"),
        // How far the row's menu is from the middle of its state's icon.
        // Touch screens have no menu there.
        menu: (() => {
          const middle = (selector: string) => {
            const box = row.querySelector(selector)?.getBoundingClientRect();
            return box?.width ? box.left + box.width / 2 : undefined;
          };
          const dots = middle(".finding-list-more svg");
          const state = middle(".finding-list-state .finding-workflow-mark");
          return dots !== undefined && state !== undefined
            ? dots - state
            : undefined;
        })(),
      };
    }),
  );

/** Unread, read, selected or not, every title starts on one line. */
export async function checkRowEdges(page: Page, expected?: number) {
  const rows = await rowEdges(page);
  assert(rows.length > 1);
  const edge = expected ?? rows[0]!.title;
  for (const row of rows) {
    assert.equal(row.title, edge, "Every title starts on the same line");
    // Next to its title: apart from it, and nowhere else.
    assert(
      row.gap === undefined || (row.gap >= 6 && row.gap <= 12),
      `Unread dot: ${row.gap}px`,
    );
    assert.equal(row.facts, edge, "The second line starts under the title");
    assert(
      Math.abs(row.menu ?? 0) < 0.5,
      `The row's menu is ${row.menu}px off its state's icon`,
    );
  }
  return { edge, unread: rows.map((row) => row.unread) };
}

export async function checkSettingsReturn(
  page: Page,
  runs: string,
  phone: boolean,
) {
  await page.goto(runs);
  await page
    .locator(
      phone
        ? '#mobile-runs-nav[aria-current="page"]'
        : '#runs-nav[aria-current="page"]',
    )
    .waitFor();
  const loaded = await page.evaluate(() => performance.timeOrigin);
  await page.locator(phone ? "#mobile-findings-nav" : "#findings-nav").click();
  await page.waitForURL(/\/findings(\?|$)/);
  await page.locator('[data-inbox-ready="true"]').waitFor();
  assert.equal(await page.evaluate(() => performance.timeOrigin), loaded);
  for (const project of phone ? [false] : [false, true]) {
    if (project) {
      await page.locator(".sidebar-projects a").first().click();
      await page.waitForURL(
        (url) => url.pathname.includes("/project/") && !url.hash,
      );
    }
    await openFindingsMenu(page);
    await openFindingsSubmenu(page, /^Severity/);
    await page
      .getByRole("menuitemradio", { name: "High", exact: true })
      .click();
    await page.keyboard.press("Escape");
    await page.keyboard.press("Escape");
    await page.waitForURL(
      (url) => !url.hash && url.searchParams.get("severity") === "high",
    );
    const filtered = page.url();
    await page
      .locator(
        (phone ? ".mobile-topbar" : ".lux-sidebar") + " .workspace-switcher",
      )
      .click();
    await page.getByText("Workspace settings", { exact: true }).click();
    await page.getByRole("link", { name: "Back to Findings" }).click();
    await page.waitForURL(filtered);
    assert.equal(
      await page.evaluate(() => performance.timeOrigin),
      loaded,
      "Back reloaded the workspace",
    );
    await page
      .locator(".finding-chips")
      .getByText("High", { exact: true })
      .waitFor();
  }
}
