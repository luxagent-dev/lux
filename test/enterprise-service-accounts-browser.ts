import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { enterpriseFixture } from "./enterprise-fixture.ts";
import { enterpriseBrowser } from "./enterprise-browser.ts";

const f = await enterpriseFixture("service-accounts-browser");
const user = `user_service_${randomUUID().replaceAll("-", "")}`;
const workspace = (await f.call(user, "/workspaces", "POST", { name: "Acme" }))
  .data.owner;
const app = await enterpriseBrowser(f, "service-accounts");
try {
  for (const width of [1440, 390])
    for (const theme of ["light", "dark"] as const) {
      const { page, context } = await app.page(user, workspace, width, theme);
      await page.route(
        "**/api/workspace/service-accounts",
        (route) =>
          route.fulfill({
            status: 503,
            json: { error: "Temporarily unavailable." },
          }),
        { times: 1 },
      );
      await app.openSettings(page, width, "Service accounts");
      await page.getByText("Temporarily unavailable.").waitFor();

      await page.getByRole("button", { name: "Try again" }).click();
      await page
        .getByText("Temporarily unavailable.")
        .waitFor({ state: "detached" });
      await page
        .getByRole("button", { name: "New service account", exact: true })
        .click();
      await page
        .getByLabel("Service account name", { exact: true })
        .fill(`Build checks ${width} ${theme}`);
      await page
        .getByRole("button", { name: "Save service account", exact: true })
        .click();
      const row = page
        .locator("li")
        .filter({ hasText: `Build checks ${width} ${theme}` });
      await row.getByRole("button", { name: "Tokens", exact: true }).click();
      await page
        .getByRole("button", { name: "New token", exact: true })
        .click();
      await page.getByLabel("Token name", { exact: true }).fill("CI reader");
      await page
        .getByRole("button", { name: "Create token", exact: true })
        .click();
      await page
        .getByRole("heading", { name: "CI reader is ready", exact: true })
        .waitFor();
      await page.getByRole("button", { name: "Done", exact: true }).click();
      await page
        .getByRole("button", { name: "Tokens", exact: true })
        .last()
        .click();
      await page.getByRole("button", { name: "Rotate", exact: true }).click();
      await page
        .getByRole("button", { name: "Create token", exact: true })
        .click();
      await page
        .getByRole("heading", { name: "CI reader is ready", exact: true })
        .waitFor();
      await page.getByRole("button", { name: "Done", exact: true }).click();
      await page
        .getByRole("heading", { name: "Service accounts", exact: true })
        .waitFor();
      const report = await app.audit(page, `${width}-${theme}`);
      assert.deepEqual(report.findings, []);
      await context.close();
    }
} finally {
  await app.close();
  await f.close();
}
