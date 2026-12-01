// Owner navigation uses the actual workspace and a local admin destination.
// The real Next admin guard is verified by hosted-browser.ts. No paid calls.
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium } from "playwright";
import { createLux } from "./local-server.ts";
import { checkPage } from "./ui-audit.ts";

const directory = await mkdtemp(join(tmpdir(), "lux-logs-ui-"));
const app = await createLux({ directory, port: 0, worker: false });
const browser = await chromium.launch(
  process.platform === "darwin" ? { channel: "chrome" } : {},
);
const output = "test-results/owner-logs/ui";
await mkdir(output, { recursive: true });
const policy = JSON.parse(await readFile("ui-policy.json", "utf8"));
const receipts: unknown[] = [];
try {
  for (const width of [1440, 390])
    for (const colorScheme of ["light", "dark"] as const) {
      const context = await browser.newContext({
        viewport: { width, height: 960 },
        colorScheme,
      });
      let operator = true;
      await context.route("**/api/state*", async (route) => {
        const response = await route.fetch();
        await route.fulfill({
          response,
          json: { ...(await response.json()), hosted: true, operator },
        });
      });
      await context.route("**/admin", (route) =>
        route.fulfill({
          contentType: "text/html",
          body: "<title>Log navigation</title>",
        }),
      );
      await context.route("**/api/tokens", (route) =>
        route.fulfill({ json: [] }),
      );
      const page = await context.newPage();
      page.setDefaultTimeout(15000);
      await page.goto(app.origin);
      await page
        .getByRole("button", { name: "Settings", exact: true })
        .waitFor();
      const openSettings = async () => {
        await page
          .getByRole("button", { name: "Settings", exact: true })
          .click();
      };
      const polled = await page.evaluate(async () =>
        (await fetch("/api/state?revision=fixture-poll")).json(),
      );
      assert.equal(
        polled.operator,
        true,
        "Operator fixture must survive revision polling",
      );
      await openSettings();
      const entry =
        width === 390
          ? page.getByRole("button", { name: "Admin", exact: true })
          : page.getByRole("menuitem", { name: "Admin", exact: true });
      await entry.waitFor();
      const report = await checkPage(page, policy);
      const affected = await page.evaluate(
        (findings) =>
          findings.filter((finding) =>
            document
              .querySelector(finding.selector)
              ?.closest('[role="menu"], .mobile-menu-panel'),
          ),
        report.findings,
      );
      assert.deepEqual(affected, []);
      await page.screenshot({
        path: `${output}/${width}-${colorScheme}.png`,
        fullPage: true,
      });
      await writeFile(
        `${output}/${width}-${colorScheme}.json`,
        JSON.stringify(report, null, 2),
      );
      await entry.focus();
      const opened = page.waitForURL("**/admin");
      await page.keyboard.press("Enter");
      await opened;
      assert.equal(new URL(page.url()).pathname, "/admin");
      await page.goto(app.origin);
      await page
        .getByRole("button", { name: "Settings", exact: true })
        .waitFor();
      await openSettings();
      const tokens =
        width === 390
          ? page.getByRole("button", { name: "Lux API tokens", exact: true })
          : page.getByRole("menuitem", { name: "Lux API tokens", exact: true });
      await tokens.click();
      await page
        .getByRole("button", { name: "New token", exact: true })
        .click();
      await page
        .getByRole("checkbox", {
          name: "Read platform logs (operators only)",
          exact: true,
        })
        .waitFor();
      const tokenReport = await checkPage(page, policy);
      await writeFile(
        `${output}/${width}-${colorScheme}-tokens.json`,
        JSON.stringify(tokenReport, null, 2),
      );
      assert.deepEqual(tokenReport.findings, []);
      await page
        .getByRole("dialog")
        .getByRole("button", { name: "Close Create token", exact: true })
        .click();
      operator = false;
      await page.reload();
      await page
        .getByRole("button", { name: "Settings", exact: true })
        .waitFor();
      await openSettings();
      assert.equal(await page.getByText("Admin", { exact: true }).count(), 0);
      receipts.push({
        width,
        colorScheme,
        ownerLink: "navigates to /admin",
        customerLink: "absent",
        affectedFindings: affected.length,
        unrelatedFindings: report.findings.length - affected.length,
      });
      await context.close();
    }
  await writeFile(
    `${output}/receipt.json`,
    JSON.stringify({ passed: true, paidCalls: 0, receipts }, null, 2),
  );
} finally {
  await browser.close();
  await app.close();
  await rm(directory, { recursive: true, force: true });
}
