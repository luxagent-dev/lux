import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { enterpriseFixture } from "./enterprise-fixture.ts";
import { chooseAgentModel } from "./agent-actions.ts";
import { enterpriseBrowser } from "./enterprise-browser.ts";
const f = await enterpriseFixture("security-policies-browser");
const user = `user_policy_browser_${randomUUID().replaceAll("-", "")}`;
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
    { projectId: project.id, name: "Checkout", model: "gpt-6.2-sol" },
    owner,
  )
).data;
const app = await enterpriseBrowser(f, "security-policies");
try {
  for (const width of [1440, 390])
    for (const theme of ["light", "dark"] as const) {
      const { page, context } = await app.page(user, owner, width, theme);
      await page.route(
        "**/api/workspace/policy",
        (route) =>
          route.fulfill({
            status: 503,
            json: { error: "Temporarily unavailable." },
          }),
        { times: 1 },
      );
      await app.openSettings(page, width, "Policies");
      await page.getByText("Temporarily unavailable.").waitFor();

      await page.getByRole("button", { name: "Try again" }).click();
      await page
        .getByText("Temporarily unavailable.")
        .waitFor({ state: "detached" });
      await page
        .getByRole("button", { name: "Save security policies", exact: true })
        .waitFor();
      await page
        .getByRole("checkbox", { name: "Anthropic", exact: true })
        .setChecked(false);
      await page
        .getByRole("checkbox", { name: "Google", exact: true })
        .setChecked(false);
      await page.getByLabel("Allowed models", { exact: true }).click();
      await page
        .getByRole("option", { name: "Selected models", exact: true })
        .click();
      await page
        .getByRole("checkbox", { name: "GPT-6.2 Sol", exact: true })
        .setChecked(false);
      await page.getByLabel("Find models", { exact: true }).fill("GPT-6 Luna");
      await page
        .getByRole("checkbox", { name: "GPT-6 Luna", exact: true })
        .setChecked(true);
      await page
        .getByLabel("Allowed target origins", { exact: true })
        .fill("https://staging.example.test");
      await page
        .getByRole("button", { name: "Save security policies", exact: true })
        .click();
      await page
        .getByText("Security policies saved.", { exact: true })
        .waitFor();
      assert.deepEqual(
        (await app.audit(page, `${width}-${theme}`)).findings,
        [],
      );
      await page
        .getByText("Administrative permissions", { exact: true })
        .click();
      assert.deepEqual(
        (await app.audit(page, `${width}-${theme}-permissions`)).findings,
        [],
      );

      await page
        .getByLabel("Allowed target origins", { exact: true })
        .fill("https://pending.example.test");
      const { revision, ...latest } = (
        await f.call(user, "/workspace/policy", "GET", undefined, owner)
      ).data;
      const external = await f.call(
        user,
        "/workspace/policy",
        "PUT",
        {
          ...latest,
          origins: ["https://other.example.test"],
          expectedRevision: revision,
        },
        owner,
      );
      assert.equal(external.status, 200);
      await page
        .getByRole("button", { name: "Save security policies", exact: true })
        .click();
      await page
        .getByText(
          "Workspace policies changed. Load the latest policies before saving.",
          { exact: true },
        )
        .waitFor();
      assert.equal(
        await page
          .getByLabel("Allowed target origins", { exact: true })
          .inputValue(),
        "https://pending.example.test",
      );
      assert.deepEqual(
        (await app.audit(page, `${width}-${theme}-conflict`)).findings,
        [],
      );
      await page
        .getByRole("button", { name: "Load latest policies", exact: true })
        .click();
      await page
        .getByRole("button", { name: "Save security policies", exact: true })
        .waitFor({ state: "visible" });
      await page.waitForFunction(
        () =>
          document.querySelector("textarea")?.value ===
          "https://other.example.test",
      );
      await page
        .getByLabel("Allowed target origins", { exact: true })
        .fill("https://staging.example.test");
      await page
        .getByRole("button", { name: "Save security policies", exact: true })
        .click();
      await page
        .getByText("Security policies saved.", { exact: true })
        .waitFor();
      const stored = await f.call(
        user,
        "/workspace/policy",
        "GET",
        undefined,
        owner,
      );
      assert.deepEqual(stored.data.models, ["gpt-6-luna"]);
      assert.deepEqual(stored.data.origins, ["https://staging.example.test"]);
      await f.call(
        user,
        `/agents/${agent.id}`,
        "PATCH",
        { model: "gpt-6.2-sol" },
        owner,
      );
      await page.goto(new URL(`#agent/${agent.id}`, page.url()).toString());
      await page
        .getByRole("button", { name: "Edit agent settings", exact: true })
        .click();
      await page.locator("#editor").waitFor();
      assert.deepEqual(
        (await app.audit(page, `${width}-${theme}-editor`)).findings,
        [],
      );
      // Only the model that the policy allows is offered.
      await page.locator("#f-model").click();
      const menu = page.getByRole("menu");
      await menu.getByRole("menuitem").first().waitFor();
      assert.equal(await menu.getByRole("menuitemradio").count(), 0);
      assert.deepEqual(await menu.getByRole("menuitem").allInnerTexts(), [
        "Show smaller models",
      ]);
      await page.keyboard.press("Escape");
      await menu.waitFor({ state: "detached" });
      await chooseAgentModel(page, "GPT-6 Luna", "Show smaller models");
      await page
        .getByRole("button", { name: "Save settings", exact: true })
        .click();
      await page.locator("#editor").waitFor({ state: "hidden" });
      assert.equal(
        (await f.call(user, `/agents/${agent.id}`, "GET", undefined, owner))
          .data.model,
        "gpt-6-luna",
      );
      await context.close();
    }
} finally {
  await app.close();
  await f.close();
}
