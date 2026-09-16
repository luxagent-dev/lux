import { chromium } from "playwright";
import assert from "node:assert/strict";
import { mkdtemp, rm, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createLux } from "./local-server.ts";
import { agentSchema, projectSchema } from "../src/domain.ts";

const directory = await mkdtemp(join(tmpdir(), "lux-history-browser-"));
const app = await createLux({ directory, port: 0, worker: false });
const browser = await chromium.launch();
try {
  const project = app.store.insert(
    "project",
    projectSchema.parse({ name: "Docs", origin: "https://docs.example.test" }),
  );
  const agent = app.store.insert(
    "agent",
    agentSchema.parse({
      projectId: project.id,
      name: "Docs reader",
      task: "Read the docs",
    }),
  );
  const run = await app.runner.startRun(agent.id);
  app.store.update("run", run.id, { state: "completed" });
  const original = app.store.insert("finding", {
    projectId: project.id,
    runId: run.id,
    title: "Checkout selector has no name",
    severity: "medium",
    surface: "/checkout",
    expected: "Selector has a name",
    actual: "The name is empty",
    basis: "Accessible control",
    steps: "Inspect the selector",
    assertion: { field: "body", operator: "contains", value: "Frontend" },
    evidenceIds: [],
    status: "confirmed",
    fingerprint: "fixture",
    verifiedAt: "2026-09-01T00:00:00.000Z",
    observedAt: "2026-09-01T00:00:00.000Z",
  });
  const again = await app.runner.startRun(agent.id);
  app.store.update("run", again.id, { state: "completed" });
  const repeated = app.store.insert("finding", {
    ...original,
    runId: again.id,
    title: "Unnamed Checkout control",
    status: "duplicate",
    duplicateOf: original.id,
    duplicateReason: "Same selector and missing name",
    observedAt: "2026-09-02T00:00:00.000Z",
  });
  const page = await browser.newPage({
    viewport: { width: 1440, height: 960 },
  });
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.goto(`${app.origin}/#findings`);
  await page.getByText("1 findings", { exact: true }).waitFor();
  assert.equal(await page.locator(".finding-list-row").count(), 1);
  await page.getByText(/2 observations/).waitFor();
  await page.goto(`${app.origin}/#finding/${original.id}`);
  await page
    .getByRole("button", { name: "Bug history and grouping", exact: true })
    .click();
  const history = page.locator(".run-disclosure").filter({
    has: page.getByRole("button", {
      name: "Bug history and grouping",
      exact: true,
    }),
  });
  await history
    .getByRole("link", { name: repeated.title, exact: true })
    .click();
  await page.waitForURL(`**/#finding/${repeated.id}`);
  await page
    .getByRole("button", { name: "Bug history and grouping", exact: true })
    .click();
  await page
    .getByRole("link", { name: "the original bug", exact: true })
    .waitFor();
  await page
    .getByRole("combobox", { name: "Original bug", exact: true })
    .click();
  await page
    .getByRole("option", { name: "Keep as a separate bug", exact: true })
    .click();
  await page
    .getByRole("textbox", { name: "Grouping reason", exact: true })
    .fill("This control has a different expected behavior.");
  await page
    .getByRole("button", { name: "Save grouping", exact: true })
    .click();
  await page
    .getByRole("button", { name: "Bug history and grouping", exact: true })
    .click();
  await page
    .getByRole("combobox", { name: "Original bug", exact: true })
    .waitFor();
  assert.equal(app.store.get("finding", repeated.id).status, "confirmed");
  assert(
    app.store
      .forRun("event", again.id)
      .some((e) => e.message.includes("different expected behavior")),
  );
  await page
    .getByRole("combobox", { name: "Original bug", exact: true })
    .click();
  await page
    .getByRole("option", {
      name: `${original.title} · ${original.surface}`,
      exact: true,
    })
    .click();
  await page
    .getByRole("textbox", { name: "Grouping reason", exact: true })
    .fill("Review confirms the same control and failure.");
  await page
    .getByRole("button", { name: "Save grouping", exact: true })
    .click();
  await page
    .getByRole("button", { name: "Bug history and grouping", exact: true })
    .click();
  await page
    .getByRole("link", { name: "the original bug", exact: true })
    .waitFor();
  assert.equal(app.store.get("finding", repeated.id).duplicateOf, original.id);
  await page.setViewportSize({ width: 390, height: 844 });
  assert(
    await page
      .getByRole("button", { name: "Bug history and grouping", exact: true })
      .isVisible(),
  );
  assert(
    await page
      .getByRole("combobox", { name: "Original bug", exact: true })
      .isVisible(),
  );
  await page.locator(".mobile-nav-trigger").waitFor({ state: "visible" });
  assert(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= innerWidth,
    ),
  );
  await mkdir("test-results", { recursive: true });
  await page.screenshot({
    path: "test-results/finding-history-mobile.png",
    fullPage: true,
  });
  await page.goto(`${app.origin}/#run/${again.id}`);
  await page
    .getByRole("button", { name: "Known bugs observed again", exact: true })
    .click();
  await page.getByRole("link", { name: repeated.title, exact: true }).waitFor();
  assert.equal(
    await page
      .getByRole("region", { name: "Run result", exact: true })
      .locator("strong")
      .innerText(),
    "0 confirmed findings",
  );
  assert.deepEqual(errors, []);
  console.log(
    "Finding history, grouping, direct links and mobile checks passed.",
  );
} finally {
  await browser.close();
  await app.close();
  await rm(directory, { recursive: true, force: true });
}
