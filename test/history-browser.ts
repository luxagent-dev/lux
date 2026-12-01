import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium } from "playwright";
import { createLux } from "./local-server.ts";
import { agentSchema, projectSchema } from "../src/domain.ts";
import { checkPage } from "./ui-audit.ts";

const directory = await mkdtemp(join(tmpdir(), "lux-history-ui-"));
const app = await createLux({
  directory,
  port: 0,
  worker: false,
  boundedHistory: true,
});
const browser = await chromium.launch(
  process.platform === "darwin" ? { channel: "chrome" } : {},
);
const output = "test-results/readiness-f03-consumers/ui";
await mkdir(output, { recursive: true });
const policy = JSON.parse(await readFile("ui-policy.json", "utf8"));
const receipts: unknown[] = [];
try {
  const project = app.store.insert(
    "project",
    projectSchema.parse({
      name: "Long-lived project",
      origin: "https://history.example.test",
    }),
  );
  for (let index = 0; index < 150; index++)
    app.store.insert(
      "project",
      projectSchema.parse({
        name: `Recent project ${index}`,
        origin: `https://project-${index}.example.test`,
      }),
    );
  const agents = [];
  for (let index = 0; index < 150; index++)
    agents.push(
      app.store.insert(
        "agent",
        agentSchema.parse({
          projectId: project.id,
          name: `Agent ${String(index).padStart(3, "0")}`,
          task: `Investigate saved assignment ${index}.`,
          mode: "vanilla",
        }),
      ),
    );
  const createdAt = Date.now() - agents.length * 1000;
  for (const [index, agent] of agents.entries())
    app.store.db
      .prepare(
        "UPDATE records SET data=json_set(data,'$.createdAt',?) WHERE id=?",
      )
      .run(new Date(createdAt + index * 1000).toISOString(), agent.id);
  for (let index = 0; index < 150; index++)
    app.store.insert("run", {
      agentId: agents[40]!.id,
      snapshot: {
        project,
        agent: {
          ...agents[40]!,
          name: `Archived run ${String(index).padStart(3, "0")}`,
        },
      },
      state: "completed",
      phase: "explore",
      verifierSessionIds: [],
      actions: 0,
      deadline: Date.now(),
      cleanPasses: 0,
      discoveryVersion: 1,
    });
  for (const width of [1440, 390])
    for (const colorScheme of ["light", "dark"] as const) {
      const context = await browser.newContext({
        viewport: { width, height: 960 },
        colorScheme,
      });
      const page = await context.newPage();
      page.setDefaultTimeout(15000);
      const errors: string[] = [];
      page.on("pageerror", (error) => errors.push(error.message));
      await page.goto(app.origin + "/#agents");
      await page
        .getByRole("link", { name: "Agent 149", exact: true })
        .waitFor();
      for (let pageNumber = 2; pageNumber <= 4; pageNumber++) {
        await page
          .getByRole("button", { name: "Next agents", exact: true })
          .click();
        await page.getByText(`Page ${pageNumber}`, { exact: true }).waitFor();
      }
      let fail = true;
      await page.route("**/api/history/search", async (route) => {
        if (fail) {
          fail = false;
          return route.fulfill({
            status: 503,
            json: { error: "History is temporarily unavailable." },
          });
        }
        return route.continue();
      });
      await page
        .getByRole("button", { name: "Next agents", exact: true })
        .click();
      await page
        .getByRole("alert")
        .filter({ hasText: "History is temporarily unavailable" })
        .waitFor();
      await page
        .getByRole("link", { name: "Agent 074", exact: true })
        .waitFor();
      await page
        .getByRole("button", { name: "Retry history", exact: true })
        .click();
      await page
        .getByRole("link", { name: "Agent 040", exact: true })
        .waitFor();
      await page.unroute("**/api/history/search");
      await page.getByRole("link", { name: "Agent 040", exact: true }).focus();
      await page.keyboard.press("Enter");
      await page
        .getByRole("heading", { name: "Agent 040", exact: true })
        .waitFor();
      await page
        .getByText("Investigate saved assignment 40.", { exact: true })
        .first()
        .waitFor();
      await page.goBack();
      await page
        .getByRole("link", { name: "Agent 040", exact: true })
        .waitFor();
      await page.getByText("Page 5", { exact: true }).waitFor();
      await page.getByLabel("Filter by project", { exact: true }).click();
      await page
        .getByRole("option", { name: "Search all projects", exact: true })
        .click();
      await page
        .getByRole("textbox", { name: "Search projects", exact: true })
        .fill("Long-lived project");
      await page
        .getByRole("button", { name: "Long-lived project", exact: true })
        .click();
      await page
        .getByRole("link", { name: "Agent 149", exact: true })
        .waitFor();
      await page.evaluate(() => {
        window.location.hash = "runs";
      });
      await page
        .getByRole("link")
        .filter({ hasText: "Archived run 149" })
        .waitFor();
      for (let number = 2; number <= 5; number++) {
        await page
          .getByRole("button", { name: "Next runs", exact: true })
          .click();
        await page.getByText(`Page ${number}`, { exact: true }).waitFor();
      }
      const oldRun = page
        .getByRole("link")
        .filter({ hasText: "Archived run 040" });
      await oldRun.focus();
      await page.keyboard.press("Enter");
      await page
        .getByRole("heading", { name: "Archived run 040", exact: true })
        .waitFor();
      await page.goBack();
      await page
        .getByRole("link")
        .filter({ hasText: "Archived run 040" })
        .waitFor();
      await page.getByText("Page 5", { exact: true }).waitFor();
      await page
        .getByLabel("Filter by project", { exact: true })
        .filter({ hasText: "Long-lived project" })
        .waitFor();
      const audit = await checkPage(page, policy);
      assert.deepEqual(audit.findings, []);
      assert(
        await page.evaluate(
          () => document.documentElement.scrollWidth <= innerWidth,
        ),
      );
      await page.screenshot({
        path: `${output}/${width}-${colorScheme}.png`,
        fullPage: true,
      });
      await writeFile(
        `${output}/${width}-${colorScheme}.json`,
        JSON.stringify(audit, null, 2),
      );
      assert.deepEqual(errors, []);
      receipts.push({
        width,
        colorScheme,
        oldAgent: agents[40]!.id,
        pageRestored: 5,
        loadErrorRecovered: true,
        keyboardNavigation: true,
      });
      await context.close();
    }
  await writeFile(
    `${output}/receipt.json`,
    JSON.stringify({ passed: true, receipts }, null, 2),
  );
} finally {
  await browser.close();
  await app.close();
  await rm(directory, { recursive: true, force: true });
}
