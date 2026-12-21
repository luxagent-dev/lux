// E2E for the project list in Workspace settings with a real app and storage.
// Adding or renaming a project must show in that list without Refresh or a
// reload, including after leaving Settings and coming back.
// Failures this catches: the list keeps "No projects." after an add; the list
// keeps the old name after a rename; the cached list survives navigation.
// Evidence: test-results/settings-projects/receipt.json and screenshots.
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium, type Page } from "playwright";
import { createLux } from "./local-server.ts";

const output = "test-results/settings-projects";
await mkdir(output, { recursive: true });
const directory = await mkdtemp(join(tmpdir(), "lux-settings-projects-"));
const app = await createLux({ directory, worker: false, port: 0 });
const browser = await chromium.launch(
  process.platform === "darwin" ? { channel: "chrome" } : {},
);
const steps: { step: string; listed: string[] }[] = [];

async function openSetting(page: Page, name: string) {
  await page
    .getByRole("button", { name: "Settings", exact: true })
    .filter({ visible: true })
    .click();
  await page.getByRole("menuitem", { name, exact: true }).click();
}
const projects = (page: Page) => page.locator(".workspace-projects");
async function listed(page: Page, step: string, expected: string) {
  await openSetting(page, "Workspace settings");
  const list = projects(page);
  await list.getByText(expected, { exact: true }).waitFor({ timeout: 5000 });
  const names = await list.locator(".record-row strong").allInnerTexts();
  steps.push({ step, listed: names });
  await page.screenshot({ path: `${output}/${step}.png` });
  return names;
}

try {
  const page = await browser.newPage({
    viewport: { width: 1440, height: 1000 },
  });
  const pageErrors: string[] = [];
  page.on("pageerror", (error) => pageErrors.push(error.message));
  await page.goto(app.origin);

  // Load the empty list first so a cached copy exists, as a customer would.
  await openSetting(page, "Workspace settings");
  await projects(page).getByText("No projects.", { exact: true }).waitFor();
  steps.push({ step: "empty", listed: [] });

  await openSetting(page, "Add project");
  await page.getByLabel(/^Application URL/).fill("https://shop.example.test");
  await page.getByRole("button", { name: /^Project options/ }).click();
  await page.getByLabel(/^Project name/).fill("Shop");
  await page.getByRole("button", { name: "Add project", exact: true }).click();
  await page.getByRole("button", { name: "Add project", exact: true }).waitFor({
    state: "hidden",
  });
  assert.deepEqual(await listed(page, "added", "Shop"), ["Shop"]);
  assert.equal(
    await projects(page).getByText("No projects.", { exact: true }).count(),
    0,
  );

  await projects(page)
    .getByRole("button", { name: "Edit", exact: true })
    .click();
  const name = page.getByLabel(/^Project name/);
  if (!(await name.isVisible()))
    await page.getByRole("button", { name: /^Project options/ }).click();
  await name.fill("Shop renamed");
  await page.getByRole("button", { name: "Save project", exact: true }).click();
  await page
    .getByRole("button", { name: "Save project", exact: true })
    .waitFor({
      state: "hidden",
    });
  assert.deepEqual(await listed(page, "renamed", "Shop renamed"), [
    "Shop renamed",
  ]);
  assert.deepEqual(pageErrors, []);
  await writeFile(
    `${output}/receipt.json`,
    JSON.stringify(
      {
        command:
          "node scripts/test-suite.mjs browser test/settings-projects-browser.ts",
        inputs: {
          origin: "https://shop.example.test",
          names: ["Shop", "Shop renamed"],
        },
        expected:
          "Each change shows in Workspace settings without Refresh or reload.",
        steps,
      },
      null,
      2,
    ),
  );
} finally {
  await browser.close();
  await app.close();
}
