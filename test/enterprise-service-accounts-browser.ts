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

  // Someone who created tokens leaves, or stops being an administrator.
  for (const width of [1440, 390])
    for (const theme of ["dark", "light"] as const) {
      const company = (
        await f.call(user, "/workspaces", "POST", { name: "Acme" })
      ).data.owner;
      const join = async (name: string) => {
        const person = `user_${name}_${randomUUID().slice(0, 8)}`;
        const invited = await f.call(
          user,
          "/workspace/invitations",
          "POST",
          { email: `${person}@example.test`, role: "admin" },
          company,
        );
        await f.call(person, "/workspace/invitations/accept", "POST", {
          token: invited.data.token,
        });
        const account = await f.call(
          person,
          "/workspace/service-accounts",
          "POST",
          { name: `${name} pipeline`, role: "admin" },
          company,
        );
        for (const [token, scopes] of [
          ["Deploy", ["admin", "read"]],
          ["Nightly checks", ["read", "run"]],
        ])
          assert.equal(
            (
              await f.call(
                person,
                `/workspace/service-accounts/${account.data.id}/tokens`,
                "POST",
                { name: token, scopes, expiresInDays: 30 },
                company,
              )
            ).status,
            201,
          );
        if (name === "bob")
          assert.equal(
            (
              await f.call(
                person,
                "/workspace/connectors",
                "POST",
                {
                  name: "Office network",
                  origins: ["https://intranet.example.test"],
                  image: `sha256:${"a".repeat(64)}`,
                  capacity: 1,
                },
                company,
              )
            ).status,
            200,
          );
        return `${person}@example.test`;
      };
      const [bob, carol] = [await join("bob"), await join("carol")];
      const { page, context } = await app.page(user, company, width, theme);
      const shot = async (name: string) => {
        const report = await app.audit(page, `${name}-${width}-${theme}`);
        assert.deepEqual(report.findings, []);
      };
      const dialog = page.getByRole("alertdialog");
      await app.openSettings(page, width, "Members");
      await page.getByRole("button", { name: `Actions for ${bob}` }).click();
      await page
        .getByRole("menuitem", { name: "Remove from workspace" })
        .click();
      await dialog
        .getByText(
          "They lose access to this workspace right away. Their runs and findings stay. Admin tokens they created stop working: Deploy (bob pipeline, Administrator). Other tokens they created keep working: Nightly checks (bob pipeline, Administrator). Private connectors they set up keep working: Office network.",
        )
        .waitFor();
      await shot("remove");
      await dialog.getByRole("button", { name: "Remove", exact: true }).click();
      await page.getByText(bob).waitFor({ state: "detached" });
      // Tokens from before Lux stopped them at removal are still listed.
      await f.pool.query(
        "UPDATE lux_customer_tokens SET revoked_at=NULL WHERE owner=$1 AND name='Deploy'",
        [company],
      );

      const role = page.getByRole("combobox", { name: `Role for ${carol}` });
      const choose = async () => {
        await role.click();
        await page.getByRole("option", { name: "Operator" }).click();
        await dialog
          .getByText(
            "Admin tokens they created stop working: Deploy (carol pipeline, Administrator). Other tokens they created keep working: Nightly checks (carol pipeline, Administrator).",
          )
          .waitFor();
      };
      await choose();
      await shot("role");
      await dialog.getByRole("button", { name: "Cancel" }).click();
      await dialog.waitFor({ state: "detached" });
      assert.match((await role.textContent())!, /Administrator/);
      await choose();
      await dialog.getByRole("button", { name: "Change role" }).click();
      await dialog.waitFor({ state: "detached" });
      // They create nothing as an operator, so the next change asks nothing.
      await page.waitForFunction(
        (label) =>
          document
            .querySelector(`[role=combobox][aria-label="${label}"]`)
            ?.textContent?.includes("Operator"),
        `Role for ${carol}`,
      );

      await page.goto(page.url().split("#")[0]!);
      await app.openSettings(page, width, "Service accounts");
      const row = page.locator("li").filter({ hasText: "bob pipeline" });
      await row.getByText("Administrator · 2 tokens to rotate").waitFor();
      await shot("accounts");
      await row.getByRole("button", { name: "Tokens", exact: true }).click();
      await page
        .getByText(`Created by ${bob}, who is no longer an administrator`, {
          exact: true,
        })
        .waitFor();
      await page
        .getByText(
          `Stopped: created by ${bob}, who is no longer an administrator`,
          { exact: true },
        )
        .waitFor();
      await shot("tokens");
      // Rotating makes it the current administrator's token.
      await page
        .locator(".token-row", { hasText: "Nightly checks" })
        .getByRole("button", { name: "Rotate", exact: true })
        .click();
      await page
        .getByRole("button", { name: "Create token", exact: true })
        .click();
      await page.getByRole("button", { name: "Done", exact: true }).click();
      await page
        .getByRole("heading", { name: "Service accounts", exact: true })
        .waitFor();
      await row.getByText("Administrator · 1 token to rotate").waitFor();
      await context.close();
    }
} finally {
  await app.close();
  await f.close();
}
