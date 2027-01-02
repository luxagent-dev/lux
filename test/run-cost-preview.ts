// Failures this guards against: a preview that takes the focus, dims or moves
// the page, or closes under the pointer on its way in; a press that closes the
// preview or moves its first lines; a window that leaves the screen or keeps
// the focus after it closes; and a preview that hides an unknown, pending or
// prepaid cost.
import assert from "node:assert/strict";
import type { Page } from "playwright";
import { innerSpace } from "./inner-space.ts";

const parts = (page: Page) => {
  const trigger = page.locator(".run-cost-trigger");
  const panel = page.locator(".arc-popover");
  return {
    trigger,
    panel,
    preview: page.getByRole("tooltip").filter({ hasText: "Run cost" }),
    window: page.getByRole("dialog", { name: "Run cost", exact: true }),
    close: panel.getByRole("button", { name: "Close Run cost" }),
    gone: () => panel.waitFor({ state: "detached" }),
    focused: () =>
      trigger.evaluate((button) => button === document.activeElement),
  };
};

/** The panel is done opening. It grows a little as it appears. */
const settled = (page: Page) =>
  page.waitForFunction(() => {
    const panel = document.querySelector(".arc-popover");
    return (
      panel &&
      !panel.hasAttribute("data-starting-style") &&
      !panel.getAnimations({ subtree: true }).length
    );
  });

/** Where the heading and each line of the panel start, and the panel's box. */
const lines = async (page: Page) => {
  await settled(page);
  return page.locator(".arc-popover").evaluate((panel) => {
    const top = (element: Element) => element.getBoundingClientRect();
    return [
      panel,
      ...panel.querySelectorAll("h2, .run-cost-meter, .run-cost dt, .hint"),
    ].map((element) => [top(element).left, top(element).top]);
  });
};

async function checkInside(page: Page, state: string) {
  await settled(page);
  const box = (await page.locator(".arc-popover").boundingBox())!;
  const { width, height } = page.viewportSize()!;
  assert(
    box.x >= 7.5 &&
      box.y >= 7.5 &&
      box.x + box.width <= width - 7.5 &&
      box.y + box.height <= height - 7.5,
    `${state}: ${JSON.stringify(box)} leaves the ${width}x${height} screen`,
  );
  return box;
}

/** The run page is open, with a mouse, and no cost is shown. */
export async function checkCostPreview(page: Page) {
  const { trigger, panel, preview, window, close, gone, focused } = parts(page);
  const pagePlaces = () =>
    page
      .locator("h1, .run-cost-trigger, [role=tab], .run-finding-option")
      .evaluateAll((items) =>
        items.map((item) => JSON.stringify(item.getBoundingClientRect())),
      );
  await page.mouse.move(2, 2);
  const before = await pagePlaces();
  const active = await page.evaluateHandle(() => document.activeElement);

  // Hover shows the short version, and the page stays as it is.
  await trigger.hover();
  await preview.waitFor();
  assert(
    await active.evaluate((element) => element === document.activeElement),
    "A preview takes no focus",
  );
  assert.deepEqual(await pagePlaces(), before, "The page does not move");
  assert.equal(
    await page.locator(".lux-dialog, [data-base-ui-inert]").count(),
    0,
  );
  assert.equal(await trigger.getAttribute("aria-expanded"), "false");
  assert.equal(
    await trigger.getAttribute("aria-describedby"),
    await preview.getAttribute("id"),
  );
  assert.equal(await close.count(), 0);
  assert.equal(await panel.getByText("Input tokens").count(), 0);
  assert.equal(await panel.getByText("OpenAI, paid by you").count(), 1);
  const from = (await trigger.boundingBox())!;
  const to = await checkInside(page, "preview");
  const gap = Math.max(
    to.x - (from.x + from.width),
    to.y - from.y - from.height,
  );
  assert(gap > 0 && gap < 12, `The preview is ${gap}px from the icon`);
  assert((await innerSpace(panel)) >= 12);

  // The pointer can move into it, and it closes once the pointer leaves.
  await page.mouse.move(to.x + 30, to.y + 30, { steps: 12 });
  await page.waitForTimeout(500);
  assert(await preview.isVisible(), "The preview stays under the pointer");
  await page.mouse.move(2, 2);
  await gone();

  // A press keeps the lines where they are and adds the rest below them.
  await trigger.hover();
  await preview.waitFor();
  const short = await lines(page);
  await trigger.click();
  await window.waitFor();
  await panel.getByText("Input tokens", { exact: true }).waitFor();
  assert.deepEqual(await lines(page), short, "The first lines do not move");
  await page.mouse.move(2, 2);
  await page.waitForTimeout(500);
  assert(await window.isVisible(), "A window outlives the hover");
  assert.equal(await trigger.getAttribute("aria-expanded"), "true");
  assert.deepEqual(await pagePlaces(), before);
  await checkInside(page, "window");
  for (const leave of [
    () => close.click(),
    () => page.keyboard.press("Escape"),
    () => page.mouse.click(page.viewportSize()!.width - 12, 4),
  ]) {
    await page.mouse.move(2, 2);
    if (!(await panel.count())) {
      // An immediate press opens the window without a preview first.
      await trigger.click();
      await window.waitFor();
    }
    await leave();
    await gone();
    assert(await focused(), "The focus returns to the cost");
  }

  // A key shows the preview where the focus is, and another one the window.
  await page.mouse.move(2, 2);
  await page.keyboard.press("Shift+Tab");
  await page.keyboard.press("Tab");
  assert(await focused());
  await preview.waitFor();
  assert(await focused(), "The preview leaves the focus on the cost");
  await page.keyboard.press("Escape");
  await gone();
  await page.keyboard.press("Shift+Tab");
  await page.keyboard.press("Tab");
  await preview.waitFor();
  await page.keyboard.press("Tab");
  await gone();
  assert(
    await page.evaluate(
      () => !!document.activeElement?.matches("[role=tab], a, button"),
    ),
    "Tab goes on to the page",
  );
  await page.keyboard.press("Shift+Tab");
  assert(await focused());
  await preview.waitFor();
  await page.keyboard.press("Enter");
  await window.waitFor();
  assert(await close.evaluate((x) => x === document.activeElement));
  await page.keyboard.press("Tab");
  assert(await close.evaluate((x) => x === document.activeElement));
  await page.keyboard.press("Enter");
  await gone();
  assert(await focused());
  await page.waitForTimeout(400);
  assert.equal(await panel.count(), 0, "Closing does not bring it back");

  // It stays on the screen when that is small, and while the page scrolls.
  const size = page.viewportSize()!;
  for (const viewport of [
    { width: 700, height: 480 },
    { width: 1024, height: 420 },
  ]) {
    await page.setViewportSize(viewport);
    await trigger.click();
    await window.waitFor();
    await lines(page);
    await checkInside(page, "small screen");
    await page.mouse.move(viewport.width / 2, viewport.height - 12);
    await page.mouse.wheel(0, 250);
    await page.waitForTimeout(250);
    await checkInside(page, "after a scroll");
    await page.keyboard.press("Escape");
    await gone();
    await page.mouse.wheel(0, -1000);
  }
  await page.setViewportSize(size);
  await page.mouse.move(2, 2);
  await page.evaluate(() => (document.activeElement as HTMLElement).blur());
}

/** A tap opens the window at once, with the same space on both sides. */
export async function checkCostTap(page: Page) {
  const { trigger, panel, window, close, gone } = parts(page);
  await trigger.tap();
  await window.waitFor();
  await panel.getByText("Output tokens", { exact: true }).waitFor();
  await lines(page);
  const box = await checkInside(page, "phone");
  const right = page.viewportSize()!.width - box.x - box.width;
  assert(Math.abs(box.x - right) < 1, `Margins: ${box.x}px and ${right}px`);
  await close.tap();
  await gone();
}

/** What the preview says, line by line. */
export async function previewText(page: Page) {
  const { trigger, preview, gone } = parts(page);
  await page.mouse.move(2, 2);
  await trigger.hover();
  await preview.waitFor();
  const text = (await preview.innerText()).split(/\n+/);
  await page.mouse.move(2, 2);
  await gone();
  return text;
}
