import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { enterpriseFixture } from "./enterprise-fixture.ts";
import { enterpriseBrowser } from "./enterprise-browser.ts";

const f = await enterpriseFixture("audit-browser");
const user = `user_audit_browser_${randomUUID().replaceAll("-", "")}`;
const workspace = (await f.call(user, "/workspaces", "POST", { name: "Acme" }))
  .data.owner;
await f.call(
  user,
  "/projects",
  "POST",
  { name: "Checkout", origin: "https://example.test" },
  workspace,
);
const app = await enterpriseBrowser(f, "audit");
try {
  for (const width of [1440, 390])
    for (const theme of ["light", "dark"] as const) {
      const { page, context } = await app.page(user, workspace, width, theme);
      await page.route(
        "**/api/workspace/audit/stream",
        (route) =>
          route.fulfill({
            status: 503,
            json: { error: "Temporarily unavailable." },
          }),
        { times: 1 },
      );
      await app.openSettings(page, width, "Audit log");
      await page.getByText("POST /projects", { exact: true }).waitFor();
      await page.getByText("Audit delivery", { exact: true }).click();
      await page.getByText("Temporarily unavailable.").waitFor();
      assert.equal(
        await page.getByText(/No destination configured/).count(),
        0,
      );
      await page.getByRole("button", { name: "Try again" }).click();
      await page
        .getByText(/No destination configured|logs.example.test · Ready/)
        .waitFor();
      await page
        .getByLabel("Audit destination URL", { exact: true })
        .fill("https://logs.example.test/lux");
      await page
        .getByRole("button", { name: "Generate signing key", exact: true })
        .click();
      await page
        .getByRole("button", { name: "Save audit delivery", exact: true })
        .click();
      await page
        .getByText("logs.example.test · Ready", { exact: true })
        .waitFor();
      // The saved status appears before the save finishes. Audit after it ends,
      // when the panel's controls are enabled again.
      await page
        .getByRole("button", { name: "Refresh audit log", exact: true })
        .and(page.locator(":enabled"))
        .waitFor();
      await page.getByText("Audit delivery", { exact: true }).click();
      assert.deepEqual(
        (await app.audit(page, `${width}-${theme}`)).findings,
        [],
      );
      const download = page.waitForEvent("download");
      await page
        .getByRole("button", {
          name: "Download latest 100 events",
          exact: true,
        })
        .click();
      assert.match((await download).suggestedFilename(), /lux-audit/);
      await context.close();
    }
} finally {
  await app.close();
  await f.close();
}
