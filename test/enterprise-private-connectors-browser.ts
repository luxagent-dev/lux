import { releaseCases } from "../scripts/test-cases.mjs";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { enterpriseFixture } from "./enterprise-fixture.ts";
import { closeAgentSetting, openAgentSetting } from "./agent-actions.ts";
import { enterpriseBrowser } from "./enterprise-browser.ts";
const f = await enterpriseFixture("private-connectors-browser");
const user = `user_private_browser_${randomUUID().replaceAll("-", "")}`;
const owner = (await f.call(user, "/workspaces", "POST", { name: "Acme" })).data
  .owner;
const project = (
  await f.call(
    user,
    "/projects",
    "POST",
    { name: "Staging", origin: "https://staging.example.test" },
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
const app = await enterpriseBrowser(f, "private-connectors");
try {
  for (const [width, theme] of releaseCases([1440, 390], [
    "light",
    "dark",
  ] as const)) {
    const { page, context } = await app.page(user, owner, width, theme);
    // The buttons are off, and paler, until the list has been read again.
    const settled = () =>
      page.locator("button:enabled", { hasText: "Add connector" }).waitFor();
    const name = `Staging ${width} ${theme}`;
    await page.route(
      "**/api/workspace/connectors",
      (route) =>
        route.fulfill({
          status: 503,
          json: { error: "Temporarily unavailable." },
        }),
      { times: 1 },
    );
    await app.openSettings(page, width, "Private connectors");
    await page.getByText("Temporarily unavailable.").waitFor();
    assert.equal(await page.getByText("No private connectors.").count(), 0);
    await page.getByRole("button", { name: "Try again" }).click();
    await page
      .getByText("Temporarily unavailable.")
      .waitFor({ state: "detached" });
    await page
      .getByRole("button", { name: "Add connector", exact: true })
      .click();
    const setup =
      "https://github.com/luxagent-dev/lux/blob/main/DEPLOYMENT.md#private-connectors";
    assert.equal(
      await page
        .getByRole("link", { name: "build the worker image" })
        .getAttribute("href"),
      setup,
    );
    await page.getByLabel("Connector name", { exact: true }).fill(name);
    await page
      .getByLabel("Approved target origins", { exact: true })
      .fill("https://staging.example.test");
    await page
      .getByLabel("Worker image ID", { exact: true })
      .fill(`sha256:${"a".repeat(64)}`);
    assert.deepEqual(
      (await app.audit(page, `${width}-${theme}-create`)).findings,
      [],
    );
    await page
      .getByRole("button", { name: "Create connector", exact: true })
      .click();
    await page
      .getByLabel("Connector token (shown once)", { exact: true })
      .waitFor();
    const token = page.getByLabel("Connector token (shown once)", {
      exact: true,
    });
    const unchanged = await token.evaluateHandle((field: HTMLInputElement) => {
      const value = field.value;
      return () =>
        field.isConnected && value.length >= 40 && field.value === value;
    });
    // The buttons are off until the list has reloaded.
    await page
      .getByRole("button", { name: "Copy token", exact: true })
      .click({ trial: true });
    assert.deepEqual(
      (await app.audit(page, `${width}-${theme}-token`, [token])).findings,
      [],
    );
    await context.route(setup.split("#")[0]!, (route) =>
      route.fulfill({ body: "Repository" }),
    );
    const [tab] = await Promise.all([
      page.waitForEvent("popup"),
      page.getByRole("link", { name: "setup instructions" }).click(),
    ]);
    assert.equal(tab.url(), setup);
    await tab.close();
    assert(await token.isVisible());
    assert(await unchanged.evaluate((same) => same()));
    await unchanged.dispose();
    await page.getByRole("button", { name: "Done", exact: true }).click();
    await token.waitFor({ state: "detached" });
    const row = page
      .locator(".record-row")
      .filter({ has: page.getByText(name, { exact: true }) });
    await row.getByRole("button", { name: "Edit", exact: true }).click();
    await page.getByLabel("Concurrent workers", { exact: true }).fill("2");
    await page
      .getByRole("button", { name: "Save connector", exact: true })
      .click();
    await row
      .getByRole("button", { name: "Rotate token", exact: true })
      .click();
    await page
      .getByRole("alertdialog")
      .getByRole("button", { name: "Rotate token", exact: true })
      .click();
    await page
      .getByLabel("Connector token (shown once)", { exact: true })
      .waitFor();
    await page.getByRole("button", { name: "Done", exact: true }).click();
    await settled();
    assert.deepEqual(
      (await app.audit(page, `${width}-${theme}-list`)).findings,
      [],
    );
    const connector = (
      await f.call(user, "/workspace/connectors", "GET", undefined, owner)
    ).data.find((item: { name: string }) => item.name === name);
    assert.equal(connector.capacity, 2);
    await page.goto(new URL(`#agent/${agent.id}`, page.url()).toString());
    await page
      .getByRole("button", { name: "Edit agent settings", exact: true })
      .click();
    const execution = await openAgentSetting(page, "Execution");
    await execution
      .getByRole("combobox", { name: "Execution", exact: true })
      .selectOption("local_worker");
    await execution
      .getByRole("combobox", { name: "Private connector", exact: true })
      .selectOption(connector.id);
    await closeAgentSetting(page);
    await page.waitForFunction(() =>
      [...document.querySelectorAll<HTMLButtonElement>("#editor button")].some(
        (button) =>
          button.textContent?.trim() === "Save settings" && !button.disabled,
      ),
    );
    assert.deepEqual(
      (await app.audit(page, `${width}-${theme}-editor`)).findings,
      [],
    );
    await page
      .getByRole("button", { name: "Save settings", exact: true })
      .click();
    await page.locator("#editor").waitFor({ state: "hidden" });
    assert.equal(
      (await f.call(user, `/agents/${agent.id}`, "GET", undefined, owner)).data
        .connectorId,
      connector.id,
    );
    await app.openSettings(page, width, "Private connectors");
    await row.getByRole("button", { name: "Revoke", exact: true }).click();
    await page
      .getByRole("alertdialog")
      .getByRole("button", { name: "Revoke", exact: true })
      .click();
    await row.getByText("Revoked", { exact: true }).waitFor();
    await settled();
    assert.deepEqual(
      (await app.audit(page, `${width}-${theme}-revoked`)).findings,
      [],
    );
    await f.call(
      user,
      `/agents/${agent.id}`,
      "PATCH",
      { execution: "openai_hosted", connectorId: null },
      owner,
    );
    await context.close();
  }
} finally {
  await app.close();
  await f.close();
}
