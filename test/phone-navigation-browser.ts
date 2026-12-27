// Failure cases: the phone's bar leaves a page out or leaves a gap where one
// was; its buttons differ in width, are too small to tap or cut off a word; it
// marks the wrong page; it shows on wide screens; the tab names the wrong page.
// Real app, store and styles; workers are off, so no run work starts.
// Evidence: test-results/phone-navigation/*.png and receipt.json.
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium, type Page } from "playwright";
import { createLux } from "./local-server.ts";
import { checkPage } from "./ui-audit.ts";
import { agentSchema, projectSchema } from "../src/domain.ts";

const output = "test-results/phone-navigation";
await mkdir(output, { recursive: true });
const policy = JSON.parse(await readFile("ui-policy.json", "utf8"));
const app = await createLux({
  directory: await mkdtemp(join(tmpdir(), "lux-phone-navigation-")),
  worker: false,
  port: 0,
});
const browser = await chromium.launch(
  process.platform === "darwin" ? { channel: "chrome" } : {},
);
const checks: string[] = [];
try {
  const project = app.store.insert(
    "project",
    projectSchema.parse({ name: "Shop", origin: "https://shop.example.test" }),
  );
  app.store.insert(
    "agent",
    agentSchema.parse({
      projectId: project.id,
      name: "Checkout",
      task: "Buy a product and check the total.",
    }),
  );
  // An open drawer owns Tab in both directions. Escape returns focus to
  // the page control that opened it, and a closed drawer stays out of Tab.
  for (const width of [390, 820]) {
    const page = await browser.newPage({
      viewport: { width, height: 900 },
      hasTouch: true,
      reducedMotion: "reduce",
    });
    await page.goto(`${app.origin}/#agents`);
    await page.getByRole("heading", { name: "Agents", exact: true }).waitFor();
    const topbar = page.locator(".mobile-topbar");
    const opener = topbar.getByRole("button", { name: "Search", exact: true });
    await opener.focus();
    await page.keyboard.press("[");
    const drawer = page.locator('.lux-sidebar[data-mobile="true"]');
    const first = drawer.locator(".workspace-switcher");
    const last = drawer.getByRole("link", { name: "Shop", exact: true });
    await drawer.locator(".workspace-switcher:focus").waitFor();
    await last.focus();
    await page.keyboard.press("Tab");
    assert(await first.evaluate((button) => button === document.activeElement));
    await page.keyboard.press("Shift+Tab");
    assert(await last.evaluate((link) => link === document.activeElement));
    await page.keyboard.press("Escape");
    await opener.and(page.locator(":focus")).waitFor();
    await page.keyboard.press("[");
    await drawer.locator(".workspace-switcher:focus").waitFor();
    await page.keyboard.press("[");
    await opener.and(page.locator(":focus")).waitFor();
    await page.keyboard.press("Shift+Tab");
    assert.equal(await drawer.locator(":focus").count(), 0);
    // Changing pages gives the workspace button focus, even when a different
    // control opened the drawer.
    for (const target of ["settings", "agents", "project"]) {
      await opener.focus();
      await page.keyboard.press("[");
      await drawer.locator(".workspace-switcher:focus").waitFor();
      if (target === "settings") {
        await first.tap();
        await page.getByRole("menuitem", { name: "Workspace settings" }).tap();
        await page.waitForURL("**/#workspace/general");
        await page.locator('[role="menu"]').waitFor({ state: "detached" });
      } else if (target === "agents") {
        await drawer.locator("#agents-nav").tap();
        await page.waitForURL("**/#agents");
      } else {
        await last.tap();
        await page.waitForURL((url) => url.href.includes(project.id));
      }
      await topbar
        .locator(".workspace-switcher:focus")
        .waitFor({ timeout: 2000 });
    }
    // On Search the shortcut moves focus immediately, before the drawer closes.
    await page.goto(`${app.origin}/search`);
    const field = page.getByRole("searchbox", {
      name: "Search this workspace",
    });
    await field.and(page.locator(":focus")).waitFor();
    await opener.focus();
    await page.keyboard.press("[");
    await drawer.locator(".workspace-switcher:focus").waitFor();
    await page.keyboard.press("/");
    await page
      .locator('.lux-sidebar[aria-hidden="true"]')
      .waitFor({ state: "attached" });
    await field.and(page.locator(":focus")).waitFor();
    await page.close();
  }
  const names = ["Findings", "Agents", "Reviews", "Runs", "Settings"];
  const fills = async (page: Page, width: number, expected: string[]) => {
    const { bar, buttons } = await page
      .locator(".mobile-menu-bar")
      .evaluate((bar) => {
        const box = (element: Element) => {
          const { left, right, width, height } =
            element.getBoundingClientRect();
          return { left, right, width, height };
        };
        return {
          bar: box(bar),
          buttons: [...bar.children].map((button) => ({
            ...box(button),
            name: button.textContent,
            cut: [...button.querySelectorAll("span")].some(
              (label) => label.scrollWidth > button.clientWidth,
            ),
          })),
        };
      });
    assert.deepEqual(
      buttons.map(({ name }) => name),
      expected,
    );
    const near = (a: number, b: number) => Math.abs(a - b) <= 1;
    assert(near(bar.left, width - bar.right), "The bar is centered");
    assert(near(buttons[0]!.left, bar.left), "The first starts the bar");
    assert(near(buttons.at(-1)!.right, bar.right), "The last ends the bar");
    const gap = buttons[1]!.left - buttons[0]!.right;
    for (const [index, button] of buttons.entries()) {
      assert(near(button.width, buttons[0]!.width), `${button.name} width`);
      assert(button.height >= 44 && button.width >= 44, `${button.name} size`);
      assert.equal(button.cut, false, `${button.name} fits`);
      if (index)
        assert(near(button.left - buttons[index - 1]!.right, gap), "Even gaps");
    }
  };
  for (const colorScheme of ["light", "dark"] as const)
    for (const width of [320, 390]) {
      const page = await browser.newPage({
        viewport: { width, height: 800 },
        colorScheme,
        hasTouch: true,
      });
      await page.goto(`${app.origin}/#findings`);
      const bar = page.getByRole("navigation", { name: "Mobile navigation" });
      await fills(page, width, names);
      for (const name of ["Agents", "Reviews", "Runs", "Findings"]) {
        const button = bar.getByRole("link", { name, exact: true });
        await button.tap();
        await page.waitForFunction(
          (title) => document.title === title,
          `${name} · Lux`,
        );
        assert.equal(
          await bar.locator("[aria-current=page]").innerText(),
          name,
        );
      }
      await page.screenshot({ path: `${output}/${colorScheme}-${width}.png` });
      const report = await checkPage(page, policy);
      assert.deepEqual(report.findings, [], `${colorScheme} ${width}`);
      // Fewer buttons still fill the bar.
      await bar
        .getByRole("link", { name: "Reviews", exact: true })
        .evaluate((button) => button.remove());
      await fills(
        page,
        width,
        names.filter((name) => name !== "Reviews"),
      );
      checks.push(`${colorScheme}-${width}`);
      await page.close();
    }
  // A phone zoomed in has no room for one row: three buttons, then the rest.
  const zoomed = await browser.newPage({
    viewport: { width: 280, height: 600 },
    hasTouch: true,
  });
  await zoomed.goto(`${app.origin}/#findings`);
  const small = zoomed.locator(".mobile-menu-bar :is(a, button)");
  await small.last().waitFor();
  const boxes = await small.evaluateAll((buttons) =>
    buttons.map((button) => {
      const { left, right, top, bottom } = button.getBoundingClientRect();
      return {
        left,
        right,
        top,
        bottom,
        cut: button.scrollWidth > button.clientWidth,
      };
    }),
  );
  assert.deepEqual(
    [...new Set(boxes.map((box) => Math.round(box.top)))].map(
      (top) => boxes.filter((box) => Math.round(box.top) === top).length,
    ),
    [3, 2],
  );
  assert(
    boxes.every(
      (box) =>
        box.left >= 0 && box.right <= 280 && box.bottom <= 600 && !box.cut,
    ),
    JSON.stringify(boxes),
  );
  await zoomed.screenshot({ path: `${output}/280.png` });
  await zoomed.close();
  checks.push("280");
  const wide = await browser.newPage({
    viewport: { width: 1280, height: 800 },
  });
  await wide.goto(`${app.origin}/#runs`);
  await wide.locator("#runs-nav").waitFor();
  assert.equal(await wide.locator(".mobile-menu").isVisible(), false);
  checks.push("wide");
  await writeFile(
    `${output}/receipt.json`,
    JSON.stringify(
      { command: "node test/phone-navigation-browser.ts", checks },
      null,
      2,
    ) + "\n",
  );
} finally {
  await browser.close();
  await app.close();
}
