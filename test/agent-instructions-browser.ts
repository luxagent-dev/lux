import { openManualAgentEditor } from "./agent-actions.ts";
import { checkPage } from "./ui-audit.ts";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium } from "playwright";
import { agentSchema } from "../src/domain.ts";
import { createLux } from "./local-server.ts";

const directory = await mkdtemp(join(tmpdir(), "lux-instructions-"));
const output = "test-results/agent-instructions";
await mkdir(output, { recursive: true });
const app = await createLux({ directory, worker: false, port: 0 });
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
      await openManualAgentEditor(page);
      await page.locator("#editor").waitFor({ state: "visible" });
      if (await page.getByLabel("Application URL").count())
        await page.getByLabel("Application URL").fill("https://example.com");
      await page.getByText("More options", { exact: true }).click();
      await page
        .getByLabel("Agent name")
        .fill(`Checkout ${width} ${colorScheme}`);
      const agentOptions = page.getByRole("button", { name: /^Agent options/ });
      if ((await agentOptions.getAttribute("aria-expanded")) !== "true")
        await agentOptions.click();
      await page
        .getByLabel("Time limit (minutes)")
        .waitFor({ state: "visible" });
      assert.equal(await agentOptions.getAttribute("aria-expanded"), "true");
      assert.equal(
        await page.getByLabel("Stop rule", { exact: true }).count(),
        0,
      );
      await page.getByLabel("Time limit (minutes)").fill("2");
      await page.getByLabel("Maximum findings").fill("1");
      await page.getByRole("button", { name: /^Limit test scope/ }).click();
      await page
        .getByLabel("Additional approved origins", { exact: true })
        .fill("https://login.example.com");
      await page.getByRole("button", { name: /^Limit test scope/ }).click();
      await page.getByLabel("Maximum findings").scrollIntoViewIfNeeded();
      // Frame complete controls inside the scroll area. A clipped combobox
      // above the dialog viewport otherwise looks like an unlabeled icon.
      await page
        .getByRole("combobox", { name: "Run frequency" })
        .evaluate((element) => {
          const scroller = element.closest(".dialog-body");
          if (scroller) {
            const top = element.getBoundingClientRect().top;
            const edge = scroller.getBoundingClientRect().top;
            if (top < edge) scroller.scrollTop -= edge - top + 16;
          }
        });
      const limitsReport = await checkPage(page, policy);

      reports.push({
        width,
        theme: "dark",
        systemColorScheme: colorScheme,
        state: "native-limits",
        ...limitsReport,
      });
      await page.screenshot({
        path: `${output}/${width}-${colorScheme}-limits.png`,
        fullPage: true,
      });
      const brief = page.locator("#f-task");
      assert.equal(await page.locator("#f-systemPrompt").count(), 0);
      await brief.fill(
        "Test checkout. Use keyboard navigation and capture screenshots of failures.",
      );
      const expectedBrief = await brief.inputValue();
      await brief.scrollIntoViewIfNeeded();
      const report = await checkPage(page, policy);
      reports.push({
        width,
        theme: "dark",
        systemColorScheme: colorScheme,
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
      assert.equal(saved.task, expectedBrief);
      assert.equal(saved.systemPrompt || "", "");
      assert.equal(saved.maxMinutes, 2);
      assert.equal(saved.maxFindings, 1);
      assert.deepEqual(saved.additionalOrigins, ["https://login.example.com"]);
      await page.goto(`${app.origin}/#agent/${saved.id}`);
      await page.getByRole("button", { name: "Edit agent settings" }).click();
      assert.equal(await page.locator("#f-task").inputValue(), expectedBrief);
      await page
        .locator("#editor")
        .getByRole("button", { name: "Cancel", exact: true })
        .click();

      const legacyTask = "t".repeat(12000);
      const legacyInstructions = "i".repeat(12000);
      const legacy = app.store.insert(
        "agent",
        agentSchema.parse({
          ...saved,
          name: `Legacy ${width} ${colorScheme}`,
          task: legacyTask,
          systemPrompt: legacyInstructions,
        }),
      );
      await page.goto(`${app.origin}/#agent/${legacy.id}`);
      await page.getByRole("button", { name: "Edit agent settings" }).click();
      const merged = `${legacyTask}\n\n${legacyInstructions}`;
      assert.equal(await page.locator("#f-task").inputValue(), merged);
      assert.equal(
        await page.locator("#f-task").getAttribute("maxlength"),
        "24002",
      );
      await page.locator("#save-editor").click();
      await page.locator("#editor").waitFor({ state: "hidden" });
      assert.equal(app.store.get("agent", legacy.id).task, merged);
      assert.equal(app.store.get("agent", legacy.id).systemPrompt || "", "");
      await page.getByRole("button", { name: "Edit agent settings" }).click();
      assert.equal(await page.locator("#f-task").inputValue(), merged);
      await page
        .locator("#f-task")
        .fill("Test sign-in. Include screenshots of reproduced failures.");
      const edited = await page.locator("#f-task").inputValue();
      let failSave = true;
      await page.route(`**/api/agents/${legacy.id}`, (route) =>
        route.request().method() === "PUT" && failSave
          ? route.fulfill({ status: 503, json: { error: "Save interrupted." } })
          : route.continue(),
      );
      await page.locator("#save-editor").click();
      await page.getByText("Save interrupted.", { exact: true }).waitFor();
      assert.equal(await page.locator("#f-task").inputValue(), edited);
      failSave = false;
      await page.locator("#save-editor").click();
      await page.locator("#editor").waitFor({ state: "hidden" });
      assert.equal(app.store.get("agent", legacy.id).task, edited);
      assert.equal(app.store.get("agent", legacy.id).systemPrompt || "", "");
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
