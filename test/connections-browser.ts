// Failure cases: a service is missing from the Connections list or has no
// logo; choosing a service shows the wrong panel or more than one; a status dot
// says connected for a service that is not; on a phone the list and the chosen
// service overlap, or there is no way back to the list; any of these states
// fails the UI policy in either color scheme.
import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { chromium, type Page } from "playwright";
import { startDesignServer } from "./design-server.ts";
import { previewUrl } from "../app/design/screens.ts";
import { checkPage } from "./ui-audit.ts";

const directory = "test-results/connections";
await mkdir(directory, { recursive: true });
const policy = JSON.parse(await readFile("ui-policy.json", "utf8"));
const app = await startDesignServer(directory);
const services = ["Slack", "Discord", "Webhook", "Linear", "Jira", "GitHub"];
const receipts: unknown[] = [];
let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined;

const audit = async (page: Page, name: string) => {
  const report = await checkPage(page, policy);
  await writeFile(`${directory}/${name}.json`, JSON.stringify(report, null, 2));
  await page.screenshot({ path: `${directory}/${name}.png` });
  assert.deepEqual(report.findings, [], `${name} has UI findings`);
  receipts.push({ state: name, findings: 0 });
};

try {
  browser = await chromium.launch();
  for (const width of [1440, 390])
    for (const mode of ["dark", "light"] as const) {
      const phone = width === 390;
      const label = `${phone ? "phone" : "desktop"}-${mode}`;
      const page = await browser.newPage({
        viewport: { width, height: 900 },
        colorScheme: mode,
        reducedMotion: "reduce",
        hasTouch: phone,
        isMobile: phone,
      });
      await page.goto(`${app.origin}${previewUrl("connections", mode)}`);
      const dialog = page.locator("#connections-dialog");
      await dialog.waitFor();
      const list = dialog.getByRole("navigation", { name: "Connections" });
      const item = (name: string) =>
        list.getByRole("button", { name: new RegExp(`^${name}\\b`) });
      const panels = dialog.locator(".connection-panel:visible");
      for (const name of services) {
        await item(name).waitFor();
        assert.equal(
          await item(name)
            .locator(".service-logo, .lux-icon:not(.connections-item-chevron)")
            .count(),
          1,
          `${name} has one mark`,
        );
      }
      // The sample account has every service connected except a webhook.
      for (const name of services)
        await item(name)
          .getByRole("img", {
            name: name === "Webhook" ? "Not connected" : "Connected",
            exact: true,
          })
          .waitFor();
      if (phone) {
        assert.equal(
          await panels.count(),
          0,
          "the list comes first on a phone",
        );
        await audit(page, `${label}-list`);
        await item("Slack").click();
        await dialog.getByRole("heading", { name: "Slack" }).waitFor();
        assert.equal(await list.isVisible(), false, "the list steps aside");
        await audit(page, `${label}-slack`);
        await dialog.getByRole("button", { name: "All connections" }).click();
        await list.waitFor();
        assert.equal(await panels.count(), 0);
      } else {
        await dialog.getByRole("heading", { name: "Slack" }).waitFor();
        await audit(page, `${label}-slack`);
        for (const name of services) {
          await item(name).click();
          await dialog.getByRole("heading", { name }).waitFor();
          assert.equal(await panels.count(), 1, `only ${name} is shown`);
          assert.equal(await item(name).getAttribute("aria-current"), "true");
        }
        await audit(page, `${label}-github`);
      }
      await page.close();
    }
  await writeFile(
    `${directory}/receipt.json`,
    JSON.stringify(
      {
        command: "node test/connections-browser.ts",
        source: "Design gallery Connections screen with in-memory sample data",
        services,
        expected:
          "Each service opens only its own panel; every state has 0 UI findings",
        actual: receipts,
      },
      null,
      2,
    ),
  );
  console.log(`Connections checks passed. Evidence: ${directory}`);
} finally {
  await browser?.close();
  await app.close();
}
