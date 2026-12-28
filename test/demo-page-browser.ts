// Failures: /demo stops opening on its own page; its dashboard never finishes
// drawing, throws, or scrolls sideways; its other views stop opening; or
// another site can show it in a frame.
//
//   bun run build && node test/demo-page-browser.ts
import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { previewUrl } from "../app/design/screens.ts";
import { chromium, type Page } from "playwright";
import { startProductionApp } from "./production-app.ts";

// Chrome can still click a display:contents label that swallows a Firefox tap.
async function checkLabels(page: Page) {
  const blocked = await page
    .locator("button .contents, a .contents")
    .evaluateAll((labels) =>
      labels
        .filter((label) => {
          const style = getComputedStyle(label);
          return style.display === "contents" && style.pointerEvents !== "none";
        })
        .map((label) => label.closest("button, a")?.outerHTML),
    );
  assert.deepEqual(
    blocked,
    [],
    "Boxless labels must pass taps to their controls",
  );
}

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
      await checkLabels(page);
      await create.tap();
      await page.locator("#new-investigation").waitFor();
      checks.push(
        "390px: opens New investigation on the first tap after search",
      );

      await page.goto(app.origin + previewUrl("findings", "dark", "empty"));
      const start = page.locator("#first-repository-continue");
      await start.waitFor();
      await checkLabels(page);
      await start.tap();
      await page.locator("#first-repository-error").waitFor();

      // Disconnect only the in-memory demo installations to show empty Tests.
      await page.evaluate(async () => {
        const path = "/api/deployments/github";
        const { installations } = (await (await fetch(path)).json()) as {
          installations: { installation_id: number }[];
        };
        for (const installation of installations)
          await fetch(`${path}/installations/${installation.installation_id}`, {
            method: "DELETE",
          });
        location.hash = "checks";
      });
      const connect = page.getByRole("button", {
        name: "Connect GitHub",
        exact: true,
      });
      await connect.waitFor();
      await checkLabels(page);
      await connect.tap();
      await page
        .getByRole("heading", { name: "Test pull requests", exact: true })
        .waitFor();
      checks.push("390px: taps Continue and Connect GitHub on empty pages");

      await page.goto(app.origin + previewUrl("agent", "dark"));
      const result = page.getByRole("link", {
        name: "View result",
        exact: true,
      });
      await result.waitFor();
      await checkLabels(page);
      await result.tap();
      await page.waitForURL(/#run\//);
      checks.push("390px: follows View result on the first tap");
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
