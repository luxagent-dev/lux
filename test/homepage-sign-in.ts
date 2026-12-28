import type { Page } from "playwright";

/** Waits until the signed-out homepage offers "Sign in". On a phone it is in the menu of the bar. */
export async function homepageSignIn(page: Page) {
  const bar = page.getByRole("banner");
  const link = bar
    .getByRole("link", { name: "Sign in", exact: true })
    .filter({ visible: true });
  if (page.viewportSize()!.width < 1024) {
    const menu = bar.getByRole("button", { name: "Menu", exact: true });
    // A press before the page's code has started does nothing.
    await page.waitForFunction(() => "next" in window);
    await menu.click();
  }
  await link.waitFor();
}
