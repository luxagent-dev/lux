import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium, type Page } from "playwright";
import { createLux } from "./local-server.ts";
import { agentSchema, projectSchema } from "../src/domain.ts";
import { checkPage } from "./ui-audit.ts";
import { verifyMobileSettings } from "./mobile-settings-journey.ts";

// Runs and All findings are destinations, so they belong in the main
// navigation on desktop and in the mobile menu, not in Settings.
const directory = await mkdtemp(join(tmpdir(), "lux-navigation-"));
const app = await createLux({ directory, worker: false, port: 0 });
const chrome = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const browser = await chromium.launch(
  process.platform === "darwin" && existsSync(chrome)
    ? { executablePath: chrome }
    : {},
);
const output = "test-results/workspace-navigation";
await mkdir(output, { recursive: true });
const policy = JSON.parse(await readFile("ui-policy.json", "utf8"));
const receipts: unknown[] = [];
// Only the navigation surfaces are in scope; other page findings are recorded.
const navigation =
  ".lux-sidebar, [role=menu], .mobile-menu, .mobile-settings-dialog";
const audit = async (page: Page, state: string, width: number) => {
  const report = await checkPage(page, policy);
  const inScope = await page.evaluate(
    ({ findings, navigation }) =>
      findings.filter(
        (finding: { selector?: string; relatedSelector?: string }) =>
          [finding.selector, finding.relatedSelector].some((selector) => {
            try {
              return Boolean(
                selector &&
                document.querySelector(selector)?.closest(navigation),
              );
            } catch {
              return false;
            }
          }),
      ),
    { findings: report.findings, navigation },
  );
  assert.deepEqual(inScope, [], `${state} at ${width}px`);
  receipts.push({
    state,
    width,
    navigationFindings: inScope.length,
    otherFindings: report.findings.map((finding) => finding.rule),
  });
  await page.screenshot({
    path: `${output}/${width}-${state}.png`,
    animations: "disabled",
  });
};
try {
  const project = app.store.insert(
    "project",
    projectSchema.parse({ name: "Shop", origin: "https://shop.example.test" }),
  );
  const agent = app.store.insert(
    "agent",
    agentSchema.parse({
      mode: "first",
      projectId: project.id,
      name: "Checkout flow",
    }),
  );
  const run = await app.runner.startRun(agent.id);
  app.store.update("run", run.id, { state: "completed" });

  const desktop = await browser.newPage({
    viewport: { width: 1440, height: 900 },
    colorScheme: "dark",
  });
  await desktop.goto(app.origin + "/#feed");
  const sidebar = desktop.locator(".lux-sidebar");
  const items = sidebar
    .locator("[data-sidebar=menu]")
    .first()
    .locator("[data-sidebar=menu-button]");
  await items.first().waitFor();
  assert.deepEqual(
    (await items.allInnerTexts()).map((text) => text.trim()),
    ["Fixes", "Agents", "Review queue", "Runs", "All findings"],
  );
  const active = async () =>
    (
      await sidebar
        .locator("[data-sidebar=menu-button][data-active=true]")
        .allInnerTexts()
    ).map((text) => text.trim());

  await sidebar.getByRole("button", { name: "Runs", exact: true }).click();
  await desktop.getByRole("heading", { name: "Runs", exact: true }).waitFor();
  assert.deepEqual(await active(), ["Runs"]);
  await audit(desktop, "runs", 1440);

  await desktop.getByText("Checkout flow").first().click();
  await desktop.waitForURL(`**/#run/${run.id}`);
  assert.deepEqual(await active(), ["Runs"], "A run page belongs to Runs.");

  await sidebar
    .getByRole("button", { name: "All findings", exact: true })
    .click();
  await desktop
    .getByRole("heading", { name: "All findings", exact: true })
    .waitFor();
  assert.deepEqual(await active(), ["All findings"]);

  await desktop.getByRole("button", { name: "Settings", exact: true }).click();
  const menu = desktop.getByRole("menu");
  await menu
    .getByRole("menuitem", { name: "Usage and billing", exact: true })
    .waitFor();
  for (const name of ["Run history", "All findings", "Runs", "Pull requests"])
    assert.equal(
      await menu.getByRole("menuitem", { name, exact: true }).count(),
      0,
      `${name} is a destination, not a setting.`,
    );
  await audit(desktop, "settings-menu", 1440);
  await desktop.keyboard.press("Escape");

  const mobile = await browser.newPage({
    viewport: { width: 390, height: 844 },
    colorScheme: "dark",
    isMobile: true,
    hasTouch: true,
  });
  await mobile.goto(app.origin + "/#feed");
  const nav = mobile.getByRole("navigation", { name: "Mobile navigation" });
  assert.equal(
    await nav.getByRole("button", { name: "More", exact: true }).count(),
    0,
  );
  for (const name of ["Fixes", "Agents", "Reviews", "Settings"])
    await nav.getByRole("button", { name, exact: true }).waitFor();
  assert.equal(
    await nav.getByRole("button", { name: "Command", exact: true }).count(),
    0,
  );
  await audit(mobile, "mobile-navigation", 390);
  await mobile.getByRole("link", { name: "All findings", exact: true }).click();
  await mobile
    .getByRole("heading", { name: "All findings", exact: true })
    .waitFor();
  await nav.getByRole("button", { name: "Agents", exact: true }).click();
  await mobile.getByRole("link", { name: "Runs", exact: true }).click();
  await mobile.getByRole("heading", { name: "Runs", exact: true }).waitFor();
  await nav.getByRole("button", { name: "Settings", exact: true }).click();
  const panel = mobile.locator(".mobile-menu-panel");
  await panel.getByRole("heading", { name: "Settings", exact: true }).waitFor();
  await audit(mobile, "mobile-settings", 390);
  for (const name of ["Run history", "All findings"])
    assert.equal(
      await panel.getByRole("button", { name, exact: true }).count(),
      0,
    );
  await mobile.close();
  await desktop.close();
  receipts.push(...(await verifyMobileSettings(browser, app.origin, output)));
  await writeFile(
    `${output}/receipt.json`,
    JSON.stringify(
      {
        command: "node test/workspace-navigation-browser.ts",
        expected:
          "Runs and All findings are in the main navigation and mobile tabs, not in Settings.",
        receipts,
        passed: true,
      },
      null,
      2,
    ),
  );
} finally {
  await browser.close();
  await app.close();
  await rm(directory, { recursive: true, force: true });
}
