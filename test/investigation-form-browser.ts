// Failure cases: a schedule whose answer was lost is saved twice after the form
// was closed; settings that were not saved go unmentioned; a finished run that
// was blocked says that it runs now; an unknown address opens another app's
// settings; a workspace with an app is offered only repositories; the fields are
// lost when the session ends; the focus ring in the list of repositories is cut
// off; a cancelled change of GitHub's access says that GitHub is not connected.
// Built dashboard, real handlers and PostgreSQL; sign-in and GitHub are synthetic.
// Evidence: test-results/enterprise/investigation-form-browser.
import "./clerk-accounts.ts";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { Route } from "playwright";
import { enterpriseBrowser } from "./enterprise-browser.ts";
import { enterpriseFixture } from "./enterprise-fixture.ts";
import { publicGithub } from "./public-github.ts";
import type { Agent } from "../src/domain.ts";
import { PostgresStore } from "../src/postgres.ts";

const f = await enterpriseFixture("investigation-form");
const github = publicGithub({ "northwind/invoices": ["main", "next"] });
const app = await enterpriseBrowser(f, "investigation-form");
const APP = "https://staging.example.com";

try {
  await Promise.all(
    (
      [
        [1440, "light"],
        [390, "dark"],
      ] as const
    ).map(async ([width, scheme]) => {
      const user = `user_form_${randomUUID().slice(0, 8)}`;
      const { context, page } = await app.page(user, "", width, scheme);
      page.setDefaultTimeout(15_000);
      const { origin } = new URL(page.url());
      const shot = (name: string) =>
        page.screenshot({ path: `${app.output}/${name}-${width}.png` });
      const agents = async (): Promise<Agent[]> =>
        (await f.call(user, "/state")).data.agents;
      await context.route("**/api/deployments/github", (route) =>
        route.fulfill({
          json: {
            configured: true,
            installations: [{ installation_id: 7, account_login: "northwind" }],
            rules: [],
          },
        }),
      );
      await context.route("**/api/deployments/github/repositories?*", (route) =>
        route.fulfill({
          json: {
            repositories: [
              { id: 1, full_name: "northwind/invoices", private: false },
            ],
            hasMore: false,
          },
        }),
      );
      const form = page.getByRole("dialog", { name: "New investigation" });
      const save = form.locator("#save-investigation");
      const message = (text: string | RegExp) => page.getByText(text).waitFor();

      // Saying no when only the access was to change.
      await page.goto(`${origin}/?github=cancelled#findings`);
      await message(
        "Lux's access to GitHub did not change, because the request was cancelled.",
      );

      // An app without an agent: the first screen can test it.
      await f.call(user, "/projects", "POST", {
        origin: APP,
        sourceRepository: "northwind/invoices",
      });
      await page.goto(`${origin}/#findings`);
      await page.reload();
      const first = page.locator(".first-investigation");
      const testApp = first.getByRole("button", { name: "Test an app" });
      await testApp.waitFor();
      const edge = (selector: string) =>
        page
          .locator(selector)
          .evaluate((element) => element.getBoundingClientRect().left);
      assert.equal(
        await edge("#first-test-app"),
        await edge("#first-repository"),
      );
      await shot("first-screen-app");
      await testApp.click();
      await page
        .getByLabel("What should Lux test?")
        .fill("https://new.example.com Pay an invoice");
      await page.getByRole("button", { name: "Set up manually" }).click();
      const editor = page.locator("#editor");
      await editor.waitFor();
      assert.equal(
        await editor.locator("#f-projectOrigin").inputValue(),
        "https://new.example.com",
      );
      assert.match(
        await editor.locator("#f-task").inputValue(),
        /Pay an invoice/,
      );
      await shot("manual-new-address");
      await page.keyboard.press("Escape");
      await editor.waitFor({ state: "detached" });

      const open = async () => {
        await page.evaluate(() => {
          location.hash = "#agents";
        });
        const field = page.locator("#first-repository");
        const add = page.locator("#new-agent");
        await add.or(field).first().waitFor();
        if (await field.count()) {
          await page
            .getByRole("button", { name: "Choose a repository" })
            .click();
        } else await add.click();
        await form.getByLabel("Public repository address").waitFor();
      };
      // The ring around a row that has the focus stays inside the list.
      await open();
      const row = form
        .getByRole("region", { name: "On GitHub" })
        .getByRole("button", { name: "northwind/invoices" });
      await row.waitFor();
      await form.getByRole("button", { name: "Change access" }).focus();
      await page.keyboard.press("Tab");
      assert.deepEqual(
        await row.evaluate((element) => {
          const style = getComputedStyle(element);
          return [
            document.activeElement === element,
            style.outlineStyle,
            style.outlineOffset,
          ];
        }),
        [true, "solid", "-2px"],
      );
      await shot("row-focus");
      await page.keyboard.press("Escape");
      await form.waitFor({ state: "detached" });

      const fill = async (choice: { app?: boolean; schedule?: boolean }) => {
        await open();
        await form
          .getByLabel("Public repository address")
          .fill("northwind/invoices");
        await form.getByRole("button", { name: "Continue" }).click();
        await form.getByLabel("Branch").waitFor();
        if (choice.app)
          await form
            .getByRole("checkbox", {
              name: "Check bugs in staging.example.com",
            })
            .click();
        if (choice.schedule)
          await form.getByRole("button", { name: "On a schedule" }).click();
      };
      // The server saves, and the answer never arrives.
      let lose = false;
      await context.route("**/api/setup", async (route) => {
        if (!lose) return route.fallback();
        lose = false;
        const sent = route.request();
        const answer = await f.call(
          user,
          "/setup",
          "POST",
          sent.postDataJSON(),
          undefined,
          undefined,
          await sent.allHeaders(),
        );
        assert.equal(answer.status, 201, JSON.stringify(answer.data));
        await route.abort("connectionreset");
      });
      // Closing the form and saving again never makes a second schedule.
      for (const [choice, count] of [
        [{ app: true, schedule: true }, 1],
        [{ schedule: true }, 2],
      ] as const) {
        await fill(choice);
        lose = true;
        await save.click();
        await message("Lux did not answer. Try again.");
        assert.equal((await agents()).length, count);
        await form.getByRole("button", { name: "Cancel" }).click();
        await form.waitFor({ state: "detached" });
        // The page behind the form shows what was saved.
        const saved = (await agents()).map((agent) => agent.name);
        for (const name of saved)
          await page.getByText(name, { exact: true }).first().waitFor();
        await fill(choice);
        await save.click();
        await form.waitFor({ state: "detached" });
        await page.waitForURL(/agent\//);
        assert.equal((await agents()).length, count, JSON.stringify(saved));
      }
      assert((await agents()).every((agent) => agent.cronExpression));
      // Without a lost answer, the same again is a second one on purpose.
      await fill({ schedule: true });
      await save.click();
      await form.waitFor({ state: "detached" });
      assert.equal((await agents()).length, 3);

      // A change after the lost answer, in the same form.
      await fill({ schedule: true });
      await form.getByLabel("Branch").selectOption("next");
      lose = true;
      await save.click();
      await message("Lux did not answer. Try again.");
      await form.getByLabel("Cost limit (USD)").fill("9");
      await save.click();
      await message(
        "Lux saved this investigation when you tried before, without your later changes. It runs on its schedule. Close this window to see it, or save again to add another.",
      );
      await shot("later-change");
      const alert = await form.getByRole("alert").boundingBox();
      const button = await save.boundingBox();
      assert(
        alert && button && alert.y + alert.height <= button.y,
        "The message is above the buttons, not behind them.",
      );
      assert.equal((await agents()).length, 4);
      await form.getByRole("button", { name: "Cancel" }).click();

      // A blocked run that ended is not running.
      const store = new PostgresStore(`clerk:${user}`, f.pool);
      const agent = (await store.list("agent"))[0]!;
      const project = await store.get("project", agent.projectId);
      const now = new Date().toISOString();
      await store.insert("run", {
        agentId: agent.id,
        source: "api",
        model: agent.model,
        snapshot: { agent, project },
        state: "blocked",
        stopReason: "Investigation blocked",
        completedAt: now,
        phase: "explore",
        verifierSessionIds: [],
        actions: 1,
        deadline: Date.now(),
        cleanPasses: 0,
        discoveryVersion: 0,
      } as never);
      await page.goto(`${origin}/#agent/${agent.id}`);
      await page.reload();
      await message("The last run did not finish: Investigation blocked");
      assert.equal(await page.getByText(/^Running now/).count(), 0);
      await shot("blocked-run");

      // The session ends in the form. After signing in, the fields are back.
      await fill({ schedule: true });
      await form.getByLabel("Branch").selectOption("next");
      await form.getByLabel("Cost limit (USD)").fill("3.50");
      await form.getByRole("button", { name: "Daily" }).click();
      const refuse = (route: Route) =>
        route.fulfill({ status: 401, json: { error: "Sign in to continue." } });
      await context.route("**/api/**", refuse);
      await save.click();
      await form.waitFor({ state: "detached" });
      await context.unroute("**/api/**", refuse);
      await page.goto(`${origin}/#agents`);
      await page.reload();
      await form.getByLabel("Branch").waitFor();
      assert.equal(await form.getByLabel("Branch").inputValue(), "next");
      assert.equal(
        await form.getByLabel("Cost limit (USD)").inputValue(),
        "3.50",
      );
      for (const name of ["On a schedule", "Daily"])
        assert.equal(
          await form.getByRole("button", { name }).getAttribute("aria-pressed"),
          "true",
          name,
        );
      await shot("after-sign-in");
      // Once: a later visit starts with an empty form.
      await form.getByRole("button", { name: "Cancel" }).click();
      await page.reload();
      await page.locator("#new-agent").waitFor();
      assert.equal(await form.count(), 0);
      await context.close();
    }),
  );
  console.log("The form for a new investigation: all checks passed.");
} finally {
  github.restore();
  await app.close();
  await f.close();
}
