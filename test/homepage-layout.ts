import assert from "node:assert/strict";
import type { Page } from "playwright";

export async function checkHomepageLayout(page: Page) {
  assert.equal(
    await page.evaluate(
      () => document.documentElement.scrollWidth > innerWidth,
    ),
    false,
    "The page must not scroll sideways.",
  );
  // An unloaded font falls back in silence, so ask which files arrived.
  const fonts = await page.evaluate(async () => {
    await document.fonts.ready;
    const root = document.querySelector(".landing")!;
    const family = (element: Element) =>
      getComputedStyle(element).fontFamily.split(",")[0]!;
    const loaded = [...document.fonts]
      .filter((font) => font.status === "loaded")
      .map((font) => font.family);
    return [root, root.querySelector("h1")!, root.querySelector(".bar-link")!]
      .map(family)
      .map((used) => [used, loaded.includes(used)] as const);
  });
  assert.equal(new Set(fonts.map(([used]) => used)).size, 3);
  assert.ok(
    fonts.every(([, loaded]) => loaded),
    JSON.stringify(fonts),
  );
}

export async function checkPhoneHeader(page: Page, startUrl = "/sign-up") {
  const bar = page.getByRole("banner");
  const start = bar.getByRole("link", { name: "Get started", exact: true });
  const menu = bar.getByRole("button", { name: "Menu", exact: true });
  assert.deepEqual(
    await bar.evaluate((header) => {
      const { position, backgroundColor } = getComputedStyle(header);
      const { top, height } = header.getBoundingClientRect();
      return [position, backgroundColor, top, height];
    }),
    ["sticky", "rgb(4, 4, 4)", 0, 52],
  );
  const button = (await menu.boundingBox())!;
  assert.equal(button.width, 44);
  assert.equal(button.height, 44);
  assert.equal(await start.count(), 0);
  await menu.tap();
  await start.waitFor({ state: "visible" });
  assert.ok(
    await bar
      .locator(".bar-list a")
      .first()
      .evaluate((link) => link === document.activeElement),
    "Opening the menu focuses its first link.",
  );
  assert.equal(
    await bar.getByRole("link", { name: "Sign in", exact: true }).count(),
    1,
  );
  assert.equal(await bar.getByRole("link", { name: "Dashboard" }).count(), 0);
  assert.equal(await start.count(), 1);
  assert.equal(await start.getAttribute("href"), startUrl);
  await start.click({ trial: true });
  await page.keyboard.press("Escape");
  await start.waitFor({ state: "hidden" });
  assert.equal(await start.count(), 0);
  assert.ok(await menu.evaluate((button) => document.activeElement === button));
}
