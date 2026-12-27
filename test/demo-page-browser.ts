// Failures: /demo stops opening on its own page; its dashboard never finishes
// drawing, throws, or scrolls sideways; its other views stop opening; or
// another site can show it in a frame.
//
//   bun run build && node test/demo-page-browser.ts
import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { chromium } from "playwright";
import { startProductionApp } from "./production-app.ts";

const output = "test-results/demo-page";
await mkdir(output, { recursive: true });
const app = await startProductionApp();
const browser = await chromium.launch(
  process.platform === "darwin" ? { channel: "chrome" } : {},
);
const checks: string[] = [];
try {
  for (const width of [390, 1440]) {
    const page = await browser.newPage({
      colorScheme: "dark",
      hasTouch: width === 390,
      viewport: { width, height: width < 600 ? 844 : 900 },
    });
    const errors: string[] = [];
    page.on("pageerror", (error) => errors.push(error.message));
    const response = await page.goto(`${app.origin}/demo`);
    assert.equal(response?.headers()["x-frame-options"], "DENY");
    await page.waitForFunction(() => "luxDemoSettled" in window, undefined, {
      timeout: 60_000,
    });
    await page.screenshot({ path: `${output}/${width}.png` });
    assert.equal(
      await page.evaluate(
        () => document.documentElement.scrollWidth > innerWidth,
      ),
      false,
      "The demo must not scroll sideways.",
    );
    checks.push(`${width}px: draws the dashboard`);

    await page.goto(`${app.origin}/demo#agents`);
    await page
      .getByRole("heading", { name: "Agents", exact: true })
      .first()
      .waitFor();
    if (width === 390) {
      await page.getByPlaceholder("Search agents").tap();
      const create = page.locator("#new-agent:visible");
      // Chrome delivers clicks even when Firefox loses the tap on a
      // display:contents label. Check the hit target as well as the result.
      assert.equal(
        await create.evaluate((button) =>
          Array.from(button.children).some((child) => {
            const style = getComputedStyle(child);
            return (
              style.display === "contents" && style.pointerEvents !== "none"
            );
          }),
        ),
        false,
        "A label without a box must pass taps through to Create agent",
      );
      await create.tap();
      await page.locator("#quickstart-create").waitFor();
      checks.push("390px: opens Create agent on the first tap after search");
    }
    assert.deepEqual(errors, []);
    checks.push(`${width}px: opens another view`);
    await page.close();
  }
} finally {
  await writeFile(
    `${output}/receipt.json`,
    JSON.stringify(
      {
        command: "bun run build && node test/demo-page-browser.ts",
        browser: browser.version(),
        checks,
      },
      null,
      2,
    ),
  );
  await browser.close();
  app.close();
}
console.log(`Demo page: ${checks.length} checks passed. See ${output}/.`);
