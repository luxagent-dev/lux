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
  await item.hover();
  // A menu that just opened ignores the first movement over it. A hand makes
  // many; the test makes a second one.
  const box = (await item.boundingBox())!;
  await page.mouse.move(box.x + box.width / 2 + 4, box.y + box.height / 2);
  await page.locator('[role="menuitem"][aria-expanded="true"]').waitFor();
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
  page.locator(".finding-list-row").evaluateAll((rows) =>
    rows.map((row) => {
      const left = (selector: string) => {
        const box = row.querySelector(selector)!.getBoundingClientRect();
        return Math.round((box.left - row.getBoundingClientRect().left) * 10);
      };
      return {
        unread: row.hasAttribute("data-unread"),
        gap: (() => {
          const dot = row.querySelector(".finding-list-lead > .unread-dot");
          const mark = row.querySelector(".finding-list-lead svg");
          return dot && mark
            ? mark.getBoundingClientRect().left -
                dot.getBoundingClientRect().right
            : undefined;
        })(),
        title: left(".finding-list-title a"),
        facts: left(".finding-list-facts"),
      };
    }),
  );

/** Unread, read, selected or not, every title starts on one line. */
export async function checkRowEdges(
  page: Page,
  expected: number | undefined,
  stacked: boolean,
) {
  const rows = await rowEdges(page);
  assert(rows.length > 1);
  const edge = expected ?? rows[0]!.title;
  for (const row of rows) {
    assert.equal(row.title, edge, "Every title starts on the same line");
    assert(row.gap === undefined || row.gap >= 6, `Unread dot: ${row.gap}px`);
    if (stacked)
      assert.equal(row.facts, edge, "The second line starts under the title");
  }
  return { edge, unread: rows.map((row) => row.unread) };
}
