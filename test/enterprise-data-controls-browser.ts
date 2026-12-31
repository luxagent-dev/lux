import { releaseCases } from "../scripts/test-cases.mjs";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { enterpriseFixture } from "./enterprise-fixture.ts";
import { enterpriseBrowser } from "./enterprise-browser.ts";
import { PostgresStore } from "../src/postgres.ts";
import { Runner } from "../src/runner.ts";
const f = await enterpriseFixture("data-controls-browser");
const user = `user_data_browser_${randomUUID().replaceAll("-", "")}`;
const owner = (await f.call(user, "/workspaces", "POST", { name: "Acme" })).data
  .owner;
const app = await enterpriseBrowser(f, "data-controls");
const project = (
  await f.call(
    user,
    "/projects",
    "POST",
    { name: "Staging", origin: "https://example.test" },
    owner,
  )
).data;
const agent = (
  await f.call(
    user,
    "/agents",
    "POST",
    { projectId: project.id, model: "gpt-6.2-sol" },
    owner,
  )
).data;
const run = await new Runner(new PostgresStore(owner, f.pool)).startRun(
  agent.id,
);
const store = new PostgresStore(owner, f.pool);
await store.update("run", run.id, { state: "stopping" });
await store.update("run", run.id, {
  state: "stopped",
  completedAt: new Date().toISOString(),
});
try {
  for (const [width, theme] of releaseCases([1440, 390], [
    "light",
    "dark",
  ] as const)) {
    const { page, context } = await app.page(user, owner, width, theme);
    await page.route(
      "**/api/workspace/data",
      (route) =>
        route.fulfill({
          status: 503,
          json: { error: "Temporarily unavailable." },
        }),
      { times: 1 },
    );
    await app.openSettings(page, width, "Data and retention");
    await page.getByText("Temporarily unavailable.").waitFor();
    assert.equal(await page.getByText("Loading data controls…").count(), 0);
    assert.equal(await page.getByText("No deletion requests.").count(), 0);
    await page.getByRole("button", { name: "Try again" }).click();
    await page
      .getByText("Temporarily unavailable.")
      .waitFor({ state: "detached" });
    await page
      .getByRole("button", { name: "Save data controls", exact: true })
      .waitFor();
    await page
      .getByLabel("Evidence retention (days)", { exact: true })
      .fill("7");
    await page
      .getByRole("checkbox", { name: "Save screenshots", exact: true })
      .setChecked(false);
    await page
      .getByRole("checkbox", {
        name: "Redact email addresses in saved text",
        exact: true,
      })
      .setChecked(true);
    await page
      .getByRole("button", { name: "Save data controls", exact: true })
      .click();
    await page.getByText("Data controls saved.", { exact: true }).waitFor();
    assert.deepEqual((await app.audit(page, `${width}-${theme}`)).findings, []);
    const settings = (
      await f.call(user, "/workspace/data", "GET", undefined, owner)
    ).data;
    assert.equal(settings.evidenceDays, 7);
    assert.equal(settings.retainScreenshots, false);
    await page.getByLabel("Run ID", { exact: true }).fill(randomUUID());
    await page
      .getByRole("button", { name: "Delete run data", exact: true })
      .click();
    await page
      .getByRole("alertdialog")
      .getByRole("button", { name: "Delete run", exact: true })
      .click();
    await page.getByText("run not found.", { exact: true }).waitFor();
    // Audit the settled page, after the request re-enables the controls.
    await page
      .locator(
        '#workspace-data-dialog button:has-text("Refresh deletion status"):enabled',
      )
      .waitFor();
    assert.deepEqual(
      (await app.audit(page, `${width}-${theme}-error`)).findings,
      [],
    );
    await page.getByLabel("Run ID", { exact: true }).fill(run.id);
    await page
      .getByRole("button", { name: "Delete run data", exact: true })
      .click();
    await page
      .getByRole("alertdialog")
      .getByRole("button", { name: "Delete run", exact: true })
      .click();
    await page.getByText("Waiting for cleanup", { exact: true }).waitFor();
    // Audit the settled page, after the request re-enables the controls.
    await page
      .locator(
        '#workspace-data-dialog button:has-text("Refresh deletion status"):enabled',
      )
      .waitFor();
    assert.deepEqual(
      (await app.audit(page, `${width}-${theme}-deletion`)).findings,
      [],
    );
    await context.close();
  }
} finally {
  await app.close();
  await f.close();
}
