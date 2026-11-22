import assert from "node:assert/strict";
import { chromium } from "playwright";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createLux } from "./local-server.ts";
import { agentSchema, projectSchema } from "../src/domain.ts";

const evidence = JSON.parse(
  await readFile("test-results/provider-billing/acceptance.json", "utf8"),
);
assert(evidence.passed);
const directory = await mkdtemp(join(tmpdir(), "lux-billing-ui-"));
const app = await createLux({ directory, port: 0, worker: false });
const browser = await chromium.launch();
const reports: object[] = [];
const lint = process.env.LUX_LINTAPPLE_PLAYWRIGHT
  ? await import(process.env.LUX_LINTAPPLE_PLAYWRIGHT)
  : null;
const lintReports: object[] = [];
const audit = async (
  page: import("playwright").Page,
  width: number,
  status: string,
) => {
  if (!lint) return;
  await page.evaluate(async () => {
    await Promise.all(
      document
        .getAnimations()
        .filter((animation) =>
          Number.isFinite(
            Number(animation.effect?.getComputedTiming().iterations),
          ),
        )
        .map((animation) => animation.finished.catch(() => {})),
    );
  });
  try {
    await lint.expectUI(page, {
      attach: async (_name: string, attachment: { body: string }) => {
        lintReports.push(JSON.parse(attachment.body));
        await writeFile(
          `test-results/provider-billing/lint-${width}-${status}.json`,
          attachment.body,
        );
      },
    });
  } catch (error) {
    if (!(error instanceof Error) || error.name !== "AssertionError")
      throw error;
    process.exitCode = 1;
  }
};
try {
  const project = app.store.insert(
    "project",
    projectSchema.parse({ origin: "https://billing.example.test" }),
  );
  const agent = app.store.insert(
    "agent",
    agentSchema.parse({
      mode: "first",
      projectId: project.id,
      name: "Billing failure check",
      task: "Read one page",
    }),
  );
  const run = await app.runner.startRun(agent.id);
  app.store.update("run", run.id, {
    state: "blocked",
    error: evidence.detail.run.error,
  });
  const page = await browser.newPage();
  page.setDefaultTimeout(10000);
  let cost = evidence.detail.cost;
  await page.route(`**/api/runs/${run.id}`, async (route) => {
    const response = await route.fetch();
    await route.fulfill({
      response,
      json: { ...(await response.json()), cost },
    });
  });
  await mkdir("test-results/provider-billing", { recursive: true });
  for (const width of [390, 1440]) {
    await page.setViewportSize({ width, height: width === 390 ? 844 : 900 });
    for (const status of ["pending", "incomplete"] as const) {
      cost = { ...evidence.detail.cost, status };
      await page.goto(`${app.origin}/#run/${run.id}`);
      await page.reload();
      await page
        .getByText(evidence.detail.run.error, { exact: true })
        .first()
        .waitFor();
      await page
        .getByRole("button", { name: "Cost breakdown", exact: true })
        .click();
      await page
        .getByText("Some usage is missing. The final cost is unknown.", {
          exact: true,
        })
        .waitFor();
      assert.equal(
        await page.locator(".run-cost-card strong").innerText(),
        "Unknown",
      );
      assert(
        !(await page.locator("body").innerText()).includes(
          "private-provider-value",
        ),
      );
      assert(
        await page
          .locator(".run-cost-card")
          .evaluate((el) => el.getBoundingClientRect().right <= innerWidth),
      );
      const path = `test-results/provider-billing/ui-${width}-${status}.png`;
      await page.locator(".event time").first().waitFor();
      await page.screenshot({ path, fullPage: true });
      await audit(page, width, status);
      reports.push({
        width,
        status,
        errorVisible: true,
        costUnknown: true,
        path,
      });
    }
    cost = { ...evidence.knownZero, status: "estimated" };
    await page.reload();
    await page
      .getByRole("button", { name: "Cost breakdown", exact: true })
      .click();
    await page
      .getByText("This is not an invoice charge.", { exact: true })
      .waitFor();
    assert(
      (await page.locator(".run-cost-card").innerText()).includes(
        "OpenAI, paid by you: $0.00",
      ),
    );
    await page.screenshot({
      path: `test-results/provider-billing/ui-${width}-zero.png`,
      fullPage: true,
    });
    await audit(page, width, "zero");
  }
  await writeFile(
    "test-results/provider-billing/browser.json",
    JSON.stringify({ passed: true, reports }, null, 2),
  );
  if (lint)
    await writeFile(
      "test-results/provider-billing/lint.json",
      JSON.stringify(
        { passed: !lintReports.length, reports: lintReports },
        null,
        2,
      ),
    );
} finally {
  await browser.close();
  await app.close();
  await rm(directory, { recursive: true, force: true });
}
