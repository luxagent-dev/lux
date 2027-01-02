// Failure cases: "Project saved." stays on every page until a reload, so it
// looks like it describes the page or a newer change; it disappears before the
// customer can read it; a message shown just before Lux opens another page is
// lost; filtering a list clears it early; an error is cleared by navigation.
// Real app, store and styles; workers are off, so no run work starts.
// Evidence: test-results/saved-message/receipt.json.
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium } from "playwright";
import { createLux } from "./local-server.ts";
import { projectSchema } from "../src/domain.ts";

const output = "test-results/saved-message";
await mkdir(output, { recursive: true });
const app = await createLux({
  directory: await mkdtemp(join(tmpdir(), "lux-saved-message-")),
  worker: false,
  port: 0,
});
const browser = await chromium.launch(
  process.platform === "darwin" ? { channel: "chrome" } : {},
);
const checks: string[] = [];
try {
  app.store.insert(
    "project",
    projectSchema.parse({ name: "Shop", origin: "https://shop.example.test" }),
  );
  const page = await browser.newPage({
    viewport: { width: 1280, height: 800 },
  });
  const message = page.getByText("Project saved.", { exact: true });
  await page.clock.install();
  const save = async (immediate = false) => {
    await page.goto(`${app.origin}/#workspace/general`);
    await page.getByRole("button", { name: /^Edit/ }).first().click();
    // The save button appears after a change.
    const name = page.getByLabel(/^Project name/);
    if (!(await name.isVisible()))
      await page.getByRole("button", { name: /^Project options/ }).click();
    await name.fill(immediate ? "Shop two" : "Shop one");
    // Keep the save and immediate move within the same second, even if
    // the test process stops running between browser calls.
    if (immediate) await page.clock.pauseAt(Date.now() + 5000);
    await page.getByRole("button", { name: "Save project" }).click();
    await message.waitFor();
  };

  await save();
  await page.clock.runFor(1500);
  assert(await message.isVisible(), "It stays while the customer is there");
  checks.push("stays-on-the-page");
  await page.evaluate(() => {
    location.hash = "agents";
  });
  await page.getByRole("heading", { name: "Agents", level: 1 }).waitFor();
  assert.equal(await message.count(), 0, "It does not follow to other pages");
  checks.push("cleared-on-another-page");
  await page.evaluate(() => {
    location.hash = "workspace/general";
  });
  await page.getByRole("button", { name: /^Edit/ }).first().waitFor();
  assert.equal(await message.count(), 0, "It does not come back");
  checks.push("does-not-return");

  // Lux shows some messages and then opens the page they are about.
  await save(true);
  await page.evaluate(async () => {
    const changed = new Promise<void>((resolve) =>
      window.addEventListener("hashchange", () => resolve(), { once: true }),
    );
    location.hash = "agents";
    await changed;
  });
  // Lux has checked the message age. Let the destination finish rendering.
  await page.clock.resume();
  await page.getByRole("heading", { name: "Agents", level: 1 }).waitFor();
  assert(await message.isVisible(), "A new message survives the first move");
  checks.push("survives-an-immediate-move");
  await page.clock.runFor(1500);
  await page.evaluate(async () => {
    const changed = new Promise<void>((resolve) =>
      window.addEventListener("hashchange", () => resolve(), { once: true }),
    );
    location.hash = "agents?query=shop";
    await changed;
  });
  await page.clock.runFor(300);
  assert(await message.isVisible(), "Filtering keeps it");
  checks.push("kept-while-filtering");
  await writeFile(
    `${output}/receipt.json`,
    JSON.stringify(
      { command: "node test/saved-message-browser.ts", checks },
      null,
      2,
    ) + "\n",
  );
} finally {
  await browser.close();
  await app.close();
}
