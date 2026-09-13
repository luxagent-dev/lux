import { chromium } from "playwright";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createLux } from "../src/server.ts";

const directory = await mkdtemp(join(tmpdir(), "lux-ui-"));
const app = await createLux({ directory, port: 0, worker: false }),
  browser = await chromium.launch();
try {
  const page = await browser.newPage({
    viewport: { width: 1440, height: 960 },
  });
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(e.message));
  await page.goto(app.origin);
  await page
    .getByRole("heading", { name: "Create your first test agent" })
    .waitFor();
  await page.getByRole("button", { name: "Add project", exact: true }).click();
  await page.getByLabel("Project name").fill("Example application");
  await page.getByLabel("Application URL").fill("https://example.test");
  await page
    .getByLabel("Expected behavior")
    .fill("Invalid credentials must return HTTP 401.");
  await page.locator("#save-editor").click();
  await page.locator("#editor").waitFor({ state: "hidden" });
  await page.locator("#new-agent").click();
  await page.getByLabel("Agent name").fill("Login and session behavior");
  await page
    .getByLabel("Assignment")
    .fill("Test login. Invalid credentials must return HTTP 401.");
  await page
    .getByLabel("Scope", { exact: true })
    .fill(
      "GET /login test\nPOST /api/login test session\nGET /api/session support",
    );
  await page.getByLabel("Minimum interval (minutes)").fill("120");
  await page.getByLabel("Sunday", { exact: true }).uncheck();
  await page.getByLabel("Start time (UTC)").fill("09:00");
  await page.getByLabel("End time (UTC)").fill("17:00");
  await page.getByLabel("Maximum scheduled runs per month").fill("12");
  await page.locator("#save-editor").click();
  await page.getByText("Login and session behavior", { exact: true }).waitFor();
  const savedAgent = app.store.list("agent")[0]!;
  assert.equal(savedAgent.intervalMinutes, 120);
  assert.deepEqual(savedAgent.scheduleWindow, {
    days: [1, 2, 3, 4, 5, 6],
    start: "09:00",
    end: "17:00",
    maxRunsPerMonth: 12,
  });
  await page
    .getByRole("button", {
      name: "Edit Login and session behavior",
      exact: true,
    })
    .click();
  assert.equal(
    await page.getByLabel("Minimum interval (minutes)").inputValue(),
    "120",
  );
  assert.equal(
    await page.getByLabel("Sunday", { exact: true }).isChecked(),
    false,
  );
  assert.equal(await page.getByLabel("End time (UTC)").inputValue(), "17:00");
  await mkdir("test-results", { recursive: true });
  await page
    .getByLabel("Maximum scheduled runs per month")
    .scrollIntoViewIfNeeded();
  await page.screenshot({
    path: "test-results/schedule-editor.png",
    fullPage: true,
  });
  await page.locator("#save-editor").click();
  await page.locator("#editor").waitFor({ state: "hidden" });
  await page.getByRole("button", { name: "Start agent", exact: true }).click();
  await page
    .getByRole("heading", { name: "Login and session behavior" })
    .waitFor();
  await Promise.all([
    page.waitForResponse(
      (response) =>
        response.url().endsWith("/control") && response.status() === 200,
    ),
    page.getByRole("button", { name: "Pause", exact: true }).click(),
  ]);
  const run = app.store.list("run")[0]!;
  await app.runner.step(run.id);
  await page.getByRole("button", { name: "Resume", exact: true }).waitFor();
  await Promise.all([
    page.waitForResponse(
      (response) =>
        response.url().endsWith("/control") && response.status() === 200,
    ),
    page.getByRole("button", { name: "Resume", exact: true }).click(),
  ]);
  await page.getByRole("button", { name: "Pause", exact: true }).waitFor();
  await Promise.all([
    page.waitForResponse(
      (response) =>
        response.url().endsWith("/control") && response.status() === 200,
    ),
    page.getByRole("button", { name: "Stop and clean up" }).click(),
  ]);
  await app.runner.step(run.id);
  await page
    .locator(".detail-head .badge")
    .filter({ hasText: "Stopped" })
    .waitFor();
  await mkdir("test-results", { recursive: true });
  await page.screenshot({
    path: "test-results/run-desktop.png",
    fullPage: true,
  });
  await page.goto(app.origin + "/#agents");
  await page.getByRole("table").waitFor();
  assert.equal(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= innerWidth,
    ),
    true,
  );
  assert.equal(
    await page
      .locator("table")
      .evaluate((el) => el.scrollWidth <= el.clientWidth),
    true,
  );
  await page.screenshot({
    path: "test-results/agents-desktop.png",
    fullPage: true,
  });
  await page.setViewportSize({ width: 390, height: 844 });
  assert.equal(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= innerWidth,
    ),
    true,
  );
  await page.screenshot({
    path: "test-results/agents-mobile.png",
    fullPage: true,
  });
  assert.deepEqual(errors, []);
  console.log(
    "Browser workflow passed: project, agent, start, pause, resume, stop, and responsive layout.",
  );
} finally {
  await browser.close();
  await app.close();
  await rm(directory, { recursive: true, force: true });
}
