// E2E for the project list in Workspace settings with a real app and storage.
// Adding or renaming a project must show in that list without Refresh or a
// reload, including after leaving Settings and coming back.
// Failures this catches: the list keeps "No projects." after an add; the list
// keeps the old name after a rename; the cached list survives navigation; a
// rejected save puts its reason below the visible part of the form, on the first
// try or a repeat, so the button seems to do nothing.
// Evidence: test-results/settings-projects/receipt.json and screenshots.
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium, type Page } from "playwright";
import { createLux } from "./local-server.ts";
import { checkPage } from "./ui-audit.ts";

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
  // A phone opens Settings as a panel of buttons, not a menu.
  await page
    .getByRole("menuitem", { name, exact: true })
    .or(
      page
        .getByRole("dialog", { name: "Settings", exact: true })
        .getByRole("button", { name, exact: true }),
    )
    .click();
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

  // The address already has a project, and the open options make the form scroll.
  const policy = JSON.parse(await readFile("ui-policy.json", "utf8"));
  for (const [width, colorScheme] of [
    [1440, "dark"],
    [1440, "light"],
    [390, "dark"],
    [390, "light"],
  ] as const) {
    const form = await browser.newPage({
      viewport: { width, height: 640 },
      colorScheme,
      hasTouch: width === 390,
      reducedMotion: "reduce",
    });
    await form.goto(app.origin);
    await openSetting(form, "Add project");
    const address = form.getByLabel(/^Application URL/);
    await address.fill("https://shop.example.test");
    await form.getByRole("button", { name: /^Project options/ }).click();
    const error = form.getByText(
      "A project already exists for this application URL.",
      { exact: true },
    );
    for (const attempt of ["first", "repeat"]) {
      await address.scrollIntoViewIfNeeded();
      const rejected = form.waitForResponse(
        (response) => response.request().method() === "POST" && !response.ok(),
      );
      await form
        .getByRole("button", { name: "Add project", exact: true })
        .click();
      await rejected;
      await error.waitFor();
      const seen = await error.evaluate((element) => {
        const box = element.getBoundingClientRect();
        const x = box.left + box.width / 2;
        return [box.top + 1, box.bottom - 1].every((y) =>
          element.contains(document.elementFromPoint(x, y)),
        );
      });
      assert(seen, `${width} ${colorScheme} ${attempt}: the error is hidden`);
      steps.push({
        step: `${width}-${colorScheme}-${attempt}-error-visible`,
        listed: [],
      });
    }
    await form.screenshot({
      path: `${output}/${width}-${colorScheme}-duplicate.png`,
    });
    assert.deepEqual((await checkPage(form, policy)).findings, []);
    await form.close();
  }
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
          "Each change shows in Workspace settings without Refresh or reload. A rejected save shows its reason without scrolling.",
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
