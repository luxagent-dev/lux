import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve, dirname } from "node:path";
import { execFileSync } from "node:child_process";
import { realpathSync } from "node:fs";
import { chromium } from "playwright";
import { createLux } from "./local-server.ts";

const directory = await mkdtemp(join(tmpdir(), "lux-instructions-"));
const output = "test-results/agent-instructions";
await mkdir(output, { recursive: true });
const app = await createLux({ directory, worker: false, port: 0 });
const lintBin = execFileSync(
  "npm",
  ["exec", "--yes", "--package=lintapple@0.1.17", "--", "which", "lintapple"],
  { encoding: "utf8" },
).trim();
const { checkPage } = await import(
  resolve(dirname(realpathSync(lintBin)), "../src/index.js")
);
const policy = JSON.parse(await readFile("ui-policy.json", "utf8"));
const browser = await chromium.launch();
const reports: unknown[] = [];
try {
  for (const width of [390, 1440])
    for (const colorScheme of ["dark", "light"] as const) {
      const page = await browser.newPage({
        viewport: { width, height: 960 },
        colorScheme,
      });
      await page.goto(app.origin + "/#agents");
      await page.locator("#new-agent").click();
      await page.locator("#editor").waitFor({ state: "visible" });
      if (await page.getByLabel("Application URL").count())
        await page.getByLabel("Application URL").fill("https://example.com");
      await page.getByText("More options", { exact: true }).click();
      await page
        .getByLabel("Agent name")
        .fill(`Checkout ${width} ${colorScheme}`);
      await page.getByText("Agent options", { exact: false }).first().click();
      await page.getByLabel("Stop rule", { exact: true }).click();
      await page
        .getByRole("option", { name: "Autonomous", exact: true })
        .click();
      await page.getByLabel("Time limit (minutes)").fill("2");
      await page.getByLabel("Maximum findings").fill("1");
      await page
        .getByLabel("Additional approved origins", { exact: true })
        .fill("https://login.example.com");
      await page.getByLabel("Time limit (minutes)").scrollIntoViewIfNeeded();
      reports.push({
        width,
        theme: colorScheme,
        state: "native-limits",
        ...(await checkPage(page, policy)),
      });
      await page.screenshot({
        path: `${output}/${width}-${colorScheme}-limits.png`,
        fullPage: true,
      });
      await page.getByText("Additional instructions", { exact: true }).click();
      await page
        .getByLabel("Instructions", { exact: true })
        .fill("Focus on checkout.");
      await page
        .getByLabel("Instructions", { exact: true })
        .scrollIntoViewIfNeeded();
      const report = await checkPage(page, policy);
      reports.push({
        width,
        theme: colorScheme,
        state: "instructions",
        ...report,
      });
      await page.screenshot({
        path: `${output}/${width}-${colorScheme}.png`,
        fullPage: true,
      });
      await page.locator("#save-editor").click();
      await page.locator("#editor").waitFor({ state: "hidden" });
      const saved = app.store
        .list("agent")
        .find((agent) => agent.name === `Checkout ${width} ${colorScheme}`)!;
      assert.equal(saved.systemPrompt, "Focus on checkout.");
      assert.equal(saved.maxMinutes, 2);
      assert.equal(saved.maxFindings, 1);
      assert.deepEqual(saved.additionalOrigins, ["https://login.example.com"]);
      await page.goto(`${app.origin}/#agent/${saved.id}`);
      await page.getByRole("button", { name: "Edit assignment" }).click();
      await page.getByText("Additional instructions", { exact: true }).click();
      assert.equal(
        await page.getByLabel("Instructions", { exact: true }).inputValue(),
        "Focus on checkout.",
      );
      await page.close();
    }
  await writeFile(`${output}/report.json`, JSON.stringify(reports, null, 2));
  assert(
    reports.every(
      (report) => (report as { findings?: unknown[] }).findings?.length === 0,
    ),
    "Inspect the saved Lintapple report.",
  );
} finally {
  await browser.close();
  await app.close();
  await rm(directory, { recursive: true, force: true });
}
