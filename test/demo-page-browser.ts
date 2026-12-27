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
