import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { chromium } from "playwright";
import { createLux } from "./local-server.ts";
import { performanceNext } from "./performance-next.ts";
import { closeAgentSetting, openAgentSetting } from "./agent-actions.ts";

import { checkPage, expectUI, uiPolicy as policy } from "./ui-audit.mjs";

const output = "artifacts/performance/ui";
await mkdir(output, { recursive: true });
const directory = await mkdtemp(join(tmpdir(), "lux-performance-ui-"));
const app = await createLux({ directory, worker: false, port: 0 });
const production = await performanceNext(".");
const browser = await chromium.launch(
  process.platform === "darwin" ? { channel: "chrome" } : {},
);
const reports = [];
try {
  for (const width of [390, 1440]) {
    for (const colorScheme of ["light", "dark"]) {
      const context = await browser.newContext({
        viewport: { width, height: 900 },
        colorScheme,
        reducedMotion: "reduce",
      });
      const page = await context.newPage();
      const check = async (state) => {
        await page.mouse.move(0, 0);
        await page.waitForTimeout(200);
        const name = `${width}-${colorScheme}-${state}`;
        const report = await checkPage(page, policy);
        reports.push({ width, colorScheme, state, ...report });
        await writeFile(
          `${output}/${name}.json`,
          JSON.stringify(report, null, 2),
        );
        await page.screenshot({
          path: `${output}/${name}.png`,
          fullPage: true,
        });
        await expectUI(
          page,
          {
            attach: async (_name, attachment) =>
              writeFile(`${output}/${name}-attachment.json`, attachment.body),
          },
          policy,
        ).catch(() => {});
        console.log(`${name}: ${report.findings.length} findings`);
      };
      await page.goto(`${app.origin}/#agents`);
      await page
        .getByRole("heading", { name: "No agents", exact: true })
        .waitFor();
      await check("agents-empty");
      await page.locator("#new-agent").click();
      await page.getByLabel("Application URL").waitFor();
      await check("editor");
      await page.getByLabel("Application URL").fill("https://example.test");
      const findings = await openAgentSetting(page, "Maximum findings");
      await findings.getByRole("spinbutton").fill("0");
      await closeAgentSetting(page);
      await page.locator("#save-editor").click();
      await findings.waitFor();
      await findings.getByText("Enter a number from 1 to 50.").waitFor();
      await page.screenshot({
        path: `${output}/${width}-${colorScheme}-editor-invalid-focused.png`,
      });
      await closeAgentSetting(page);
      await check("editor-invalid");
      await page.getByRole("button", { name: "Cancel", exact: true }).click();
      await page.goto(`${production.origin}/home`);
      await page
        .getByRole("button", { name: "Run example", exact: true })
        .waitFor();
      await check("home");
      await page
        .getByRole("button", { name: "Run example", exact: true })
        .click();
      await page
        .getByRole("heading", { name: "Webhook guide links to a missing page" })
        .waitFor();
      await check("home-example");
      await context.close();
    }
  }
  await writeFile(`${output}/report.json`, JSON.stringify(reports, null, 2));
  process.exitCode = reports.some((report) => report.findings.length) ? 1 : 0;
} finally {
  await browser.close();
  await production.close();
  await app.close();
  await rm(directory, { recursive: true, force: true });
}
