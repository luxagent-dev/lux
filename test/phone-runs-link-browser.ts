// Failure cases: a phone has no way to reach Runs, because the bottom bar
// leaves it out and the Agents page hides its link; the link is too small to
// tap or overlaps its neighbours; it appears on wide screens, where the sidebar
// already has Runs; a phone-only back link shows on wide screens or not on
// phones. Real app, store and styles; workers are off, so no run work starts.
// Evidence: test-results/phone-runs-link/*.png and receipt.json.
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium } from "playwright";
import { createLux } from "./local-server.ts";
import { checkPage } from "./ui-audit.ts";
import { agentSchema, projectSchema } from "../src/domain.ts";

const output = "test-results/phone-runs-link";
await mkdir(output, { recursive: true });
const policy = JSON.parse(await readFile("ui-policy.json", "utf8"));
const app = await createLux({
  directory: await mkdtemp(join(tmpdir(), "lux-phone-runs-link-")),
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
  for (const colorScheme of ["light", "dark"] as const)
    for (const width of [320, 390, 900]) {
      const page = await browser.newPage({
        viewport: { width, height: 800 },
        colorScheme,
        hasTouch: true,
      });
      await page.goto(`${app.origin}/#agents`);
      await page.getByRole("heading", { name: "Agents", level: 1 }).waitFor();
      const link = page
        .getByRole("main")
        .getByRole("link", { name: "Runs", exact: true });
      await link.waitFor({ timeout: 5000 });
      const box = (await link.boundingBox())!;
      assert(box.height >= 44, `The link is ${box.height}px tall`);
      assert(box.x >= 0 && box.x + box.width <= width, "The link fits");
      const create = (await page
        .getByRole("button", { name: "Create agent" })
        .boundingBox())!;
      assert(
        box.x + box.width <= create.x ||
          create.x + create.width <= box.x ||
          box.y + box.height <= create.y ||
          create.y + create.height <= box.y,
        "The link does not cover Create agent",
      );
      assert.equal(
        await page.evaluate(
          () => document.documentElement.scrollWidth > innerWidth,
        ),
        false,
        "The page does not scroll sideways",
      );
      await page.screenshot({ path: `${output}/${colorScheme}-${width}.png` });
      const report = await checkPage(page, policy);
      assert.deepEqual(report.findings, [], `${colorScheme} ${width}`);
      await link.tap();
      await page.getByRole("heading", { name: "Runs", level: 1 }).waitFor();
      checks.push(`${colorScheme}-${width}`);
      await page.close();
    }
  const wide = await browser.newPage({
    viewport: { width: 1280, height: 800 },
  });
  await wide.goto(`${app.origin}/#agents`);
  await wide.getByRole("heading", { name: "Agents", level: 1 }).waitFor();
  assert.equal(await wide.locator(".mobile-page-link").isVisible(), false);
  await wide.locator("#runs-nav").waitFor();
  checks.push("wide");
  // Runs has the matching link back to Agents.
  for (const [width, shown] of [
    [390, true],
    [1280, false],
  ] as const) {
    await wide.setViewportSize({ width, height: 800 });
    await wide.goto(`${app.origin}/#runs`);
    await wide.getByRole("heading", { name: "Runs", level: 1 }).waitFor();
    const back = wide.locator(".back.phone-only");
    await back.waitFor({ state: "attached" });
    assert.equal(await back.isVisible(), shown, `Back link at ${width}px`);
    checks.push(`back-${width}`);
  }
  await writeFile(
    `${output}/receipt.json`,
    JSON.stringify(
      { command: "node test/phone-runs-link-browser.ts", checks },
      null,
      2,
    ) + "\n",
  );
} finally {
  await browser.close();
  await app.close();
}
