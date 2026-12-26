import assert from "node:assert/strict";
import { chromium } from "playwright";
import { startProductionApp } from "./production-app.ts";
import { reviewUnmeasuredContrast } from "./ui-contrast.ts";
const app = await startProductionApp();
const browser = await chromium.launch({ channel: "chrome" });
function photo(name: string, data: Buffer) {
  const pieces = data.toString("base64").match(/.{1,5500}/g)!;
  for (const [n, part] of pieces.entries())
    console.log("PICTURE", name, n, pieces.length, part);
}
const failed: string[] = [];
try {
  for (const width of [390, 1440, 320])
    for (const colorScheme of ["light", "dark"] as const) {
      const name = width + "-" + colorScheme;
      const page = await browser.newPage({
        viewport: { width, height: 900 },
        colorScheme,
        reducedMotion: "reduce",
      });
      await page.goto(app.origin, { waitUntil: "networkidle" });
      const replay = page.getByRole("radiogroup", {
        name: "Finding",
        exact: true,
      });
      await replay.scrollIntoViewIfNeeded();
      const slow = replay.getByText("Slow bank", { exact: true });
      const stamp = page
        .getByText("1.8s", { exact: true })
        .locator("xpath=ancestor::button[1]");
      await stamp.press("Enter");
      await page.mouse.move(0, 0);
      await page.waitForFunction(() =>
        document
          .querySelector("button[aria-current=step]")
          ?.textContent?.includes("1.8s"),
      );
      await stamp.evaluate(async (el) =>
        Promise.all(el.getAnimations().map((a) => a.finished)),
      );
      await replay.evaluate((el) =>
        el.scrollIntoView({ block: "center", behavior: "instant" }),
      );
      const selector = "button[aria-current=step] > span:last-child";
      const radio = await slow.ariaSnapshot();
      console.log("RADIO", name, radio);
      if (!(await replay.getByRole("radio", { name: /Slow bank/i }).count()))
        failed.push(name + " radio");
      if (width !== 320) photo(name + "-replay", await page.screenshot());
      try {
        const [reading] = await reviewUnmeasuredContrast(page, [
          { rule: "text-contrast", status: "unresolved", selector },
        ]);
        console.log("CONTRAST", name, JSON.stringify(reading));
      } catch (err) {
        console.log("CONTRAST", name, String(err).slice(0, 490));
        failed.push(name + " contrast");
      }
      const product = page.getByRole("region", { name: "Product" });
      await page
        .getByRole("link", { name: "See the test run", exact: true })
        .click();
      await product
        .getByText("Open the same link as someone else", { exact: true })
        .waitFor();
      const back = product.getByRole("button", { name: "Back", exact: true });
      await back.evaluate((el) =>
        el.scrollIntoView({ block: "center", behavior: "instant" }),
      );
      await back.hover();
      const tip = await back.evaluate(async (el) => {
        const style = getComputedStyle(el, "::after");
        await Promise.all(
          el.getAnimations({ subtree: true }).map((a) => a.finished),
        );
        return [
          style.content,
          style.opacity,
          style.visibility,
          style.transitionDelay,
          el.getBoundingClientRect().toJSON(),
        ];
      });
      console.log("TIP", name, JSON.stringify(tip));
      if (tip[0] !== '"Back"' || tip[1] !== "1" || tip[3] !== "0.5s")
        failed.push(name + " tip");
      if (width !== 320) photo(name + "-back", await page.screenshot());
      assert(
        await page.evaluate(
          () => document.documentElement.scrollWidth <= innerWidth,
        ),
      );
      await page.close();
    }
} finally {
  await browser.close();
  await app.close();
}
assert.deepEqual(failed, []);
