// Failure cases: the first screen asks for a running app; it offers GitHub where
// Lux has no GitHub App; an address that is no repository opens the form; a
// private repository opens the form instead of saying why it can't; a refused
// address is lost; the form drops the branch, limits or schedule; a linked
// branch isn't chosen; the investigation of a known repository makes a second
// project; a member who is not an admin can't set one up, or is offered a GitHub
// connection that the server refuses; a viewer is asked to set one up; the setup starts at another edge than the title or scrolls sideways; a
// running app needs a project of its own, or can't be removed.
// Built dashboard, real handlers and PostgreSQL; sign-in and GitHub are synthetic.
// Evidence: test-results/enterprise/connect-repository-browser.
import "./clerk-accounts.ts";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { Page } from "playwright";
import { enterpriseBrowser } from "./enterprise-browser.ts";
import { enterpriseFixture } from "./enterprise-fixture.ts";
import { publicGithub } from "./public-github.ts";
import { INVESTIGATION_TASK } from "../src/test-defaults.ts";

const f = await enterpriseFixture("connect-repository");
const github = publicGithub({
  "northwind/invoices": ["main", "next", "release/2.x"],
});
const app = await enterpriseBrowser(f, "connect-repository");
const HEADING = "Lux finds bugs in your code while you sleep";
const connection = {
  none: { configured: false, installations: [], rules: [] },
  offered: { configured: true, installations: [], rules: [] },
  connected: {
    configured: true,
    installations: [{ installation_id: 7, account_login: "northwind" }],
    rules: [],
  },
};

const account = async (role?: "operator" | "viewer") => {
  const user = `user_${role ?? "person"}_${randomUUID().slice(0, 8)}`;
  if (!role) return { user, workspace: "" };
  const admin = `user_admin_${randomUUID().slice(0, 8)}`;
  const company = (
    await f.call(admin, "/workspaces", "POST", { name: "Northwind" })
  ).data.owner as string;
  const invitation = await f.call(
    admin,
    "/workspace/invitations",
    "POST",
    { email: `${user}@example.test`, role },
    company,
  );
  const joined = await f.call(user, "/workspace/invitations/accept", "POST", {
    token: invitation.data.token,
  });
  assert.equal(joined.status, 200);
  return { user, workspace: company };
};

async function withGithub(page: Page, state: keyof typeof connection) {
  await page
    .context()
    .route("**/api/deployments/github", (route) =>
      route.fulfill({ json: connection[state] }),
    );
  await page
    .context()
    .route("**/api/deployments/github/repositories?*", (route) =>
      route.fulfill({
        json: {
          repositories: [
            { id: 1, full_name: "northwind/invoices", private: false },
            { id: 2, full_name: "northwind/billing", private: true },
          ],
          hasMore: false,
        },
      }),
    );
}
const sideways = (page: Page) =>
  page.evaluate(
    () =>
      document.documentElement.scrollWidth -
      document.documentElement.clientWidth,
  );
/** Everything in the setup starts where the page title does. */
async function oneEdge(page: Page) {
  const edges = await page.evaluate(() => {
    const text = (element: Element) => {
      const range = document.createRange();
      range.selectNodeContents(element);
      return range.getBoundingClientRect().left;
    };
    return [
      text(document.querySelector(".finding-inbox h1")!),
      text(document.querySelector(".first-investigation h2")!),
      ...[
        ...document.querySelectorAll(
          ".first-investigation > button, .first-investigation label, .first-investigation input, .first-investigation .form-error",
        ),
      ].map((element) => element.getBoundingClientRect().left),
    ];
  });
  assert(edges.length >= 4);
  for (const edge of edges)
    assert(Math.abs(edge - edges[0]!) <= 1, JSON.stringify(edges));
}
const dialog = (page: Page) =>
  page.getByRole("dialog", { name: "New investigation" });
const setup = (page: Page) =>
  page.waitForResponse(
    (response) =>
      response.url().endsWith("/api/setup") &&
      response.request().method() === "POST",
  );

try {
  await Promise.all(
    (
      [
        ["personal", undefined, 1440, "dark"],
        ["personal", undefined, 390, "dark"],
        ["personal", undefined, 390, "light"],
        ["company", "operator", 1440, "dark"],
        ["company", "operator", 390, "dark"],
      ] as const
    ).map(async ([who, role, width, scheme]) => {
      const { user, workspace } = await account(role);
      const { context, page } = await app.page(user, workspace, width, scheme);
      page.setDefaultTimeout(15_000);
      const errors: string[] = [];
      page.on("pageerror", (error) => errors.push(error.message));
      const shot = (name: string) =>
        page.screenshot({
          path: `${app.output}/${name}-${who}-${width}-${scheme}.png`,
        });
      await withGithub(page, "offered");
      await page.reload();

      // The first screen: GitHub, or a public address. No running app.
      await page.getByRole("heading", { name: HEADING }).waitFor();
      const connect = page.getByRole("button", { name: "Connect GitHub" });
      if (role)
        await page.getByLabel("Public repository", { exact: true }).waitFor();
      else {
        await connect.waitFor();
        await page.waitForFunction(
          () =>
            !document.querySelector<HTMLButtonElement>("#connect-github")!
              .disabled,
        );
      }
      // Only an admin may connect GitHub in a company workspace.
      assert.equal(await connect.count(), role ? 0 : 1);
      assert.equal(await page.getByLabel("App address").count(), 0);
      assert.equal(await page.getByText("Coming soon").count(), 0);
      await oneEdge(page);
      await shot("first");
      const report = await app.audit(page, `first-${who}-${width}-${scheme}`);
      assert.deepEqual(report.findings, []);

      const address = page.locator("#first-repository");
      await address.fill("https://staging.example.com");
      await page.getByRole("button", { name: "Continue" }).click();
      await page.getByText("Enter a GitHub repository like").waitFor();
      assert.equal(await dialog(page).count(), 0);
      assert.equal(
        await page.evaluate(() => document.activeElement?.id),
        "first-repository",
      );
      await oneEdge(page);

      // Connecting returns to the choice of a repository.
      if (!role) {
        const leaving = page.waitForRequest(
          "**/api/integrations/github/start*",
        );
        await page.route("**/api/integrations/github/start*", (route) =>
          route.fulfill({ status: 204 }),
        );
        await connect.click();
        assert.match((await leaving).url(), /returnTo=repositories/);
      }
      await withGithub(page, "connected");
      await page.goto(
        `${new URL(page.url()).origin}/?github=repositories#findings`,
      );
      const form = dialog(page);
      await form.waitFor();
      assert.doesNotMatch(page.url(), /github=/);

      // A private repository says so where it is chosen.
      await form.getByRole("button", { name: /northwind\/billing/ }).click();
      await form
        .getByText(
          "northwind/billing is private. Lux can only read public repositories for now.",
        )
        .waitFor();
      await shot("private");
      assert.equal(await form.locator("#investigation-form").count(), 0);
      // A private address that someone typed gets the same kind of answer.
      const typed = form.getByLabel("Public repository address");
      await typed.fill("github.com/northwind/secret");
      await form.getByRole("button", { name: "Continue" }).click();
      await form
        .getByText(
          "Lux can't read northwind/secret. Check its name. If it is private, it must be added from your connected GitHub account.",
        )
        .waitFor();
      assert.equal(await typed.inputValue(), "github.com/northwind/secret");

      // One form: branch, limits and time. Lux decides what to look for.
      await form.getByRole("button", { name: "northwind/invoices" }).click();
      const branch = form.getByLabel("Branch");
      await branch.waitFor();
      assert.deepEqual(await branch.locator("option").allInnerTexts(), [
        "main (default)",
        "next",
        "release/2.x",
      ]);
      await branch.selectOption("release/2.x");
      assert.equal(await form.locator("textarea").count(), 0);
      await form.getByLabel("Cost limit (USD)").fill("1.50");
      await form.getByLabel("Time limit (minutes)").fill("45");
      assert.equal(await sideways(page), 0);
      await shot("form");
      assert.deepEqual(
        (await app.audit(page, `form-${who}-${width}-${scheme}`)).findings,
        [],
      );
      await form
        .getByRole("button", { name: "On a schedule", exact: true })
        .click();
      await form.getByRole("button", { name: "Daily", exact: true }).click();
      await form.getByLabel("Time", { exact: true }).fill("07:30");
      await form.getByText("Up to 31 runs a month").waitFor();
      await form
        .getByRole("button", { name: "Schedule investigation" })
        .scrollIntoViewIfNeeded();
      await form.locator(".schedule-summary").scrollIntoViewIfNeeded();
      await shot("schedule");
      const saving = setup(page);
      await form
        .getByRole("button", { name: "Schedule investigation" })
        .click();
      const saved = await (await saving).json();
      assert.equal(
        saved.project.origin,
        "https://github.com/northwind/invoices",
      );
      assert.equal(saved.agent.branch, "release/2.x");
      // Nobody was asked for a task or a name.
      assert.equal(saved.agent.task, INVESTIGATION_TASK);
      assert.equal(saved.agent.name, "northwind/invoices (release/2.x)");
      assert.equal(saved.agent.maxCostCents, 150);
      assert.equal(saved.agent.maxMinutes, 45);
      assert.equal(saved.agent.cronExpression, "30 7 * * *");
      await form.waitFor({ state: "detached" });
      await page.getByRole("button", { name: /^Running app/ }).waitFor();
      // The page says each thing once.
      const details = page.locator(".agent-detail-view");
      assert.equal(await details.locator(".agent-target").count(), 0);
      assert.equal(await details.locator(".agent-assignment").count(), 0);
      if (width === 390) {
        // Edit and Run now are a pair of the same size.
        const [edit, run] = await Promise.all(
          ["Edit agent settings", "Run now"].map(
            async (name) =>
              (await details
                .getByRole("button", { name, exact: true })
                .boundingBox())!,
          ),
        );
        assert.equal(edit!.y, run!.y);
        assert(Math.abs(edit!.width - run!.width) <= 1);
        assert(edit!.height >= 44);
      }
      await shot("saved");

      // A link to a branch chooses it. A known repository keeps one project.
      await page.evaluate(() => {
        location.hash = "#agents";
      });
      await page.locator("#new-agent").click();
      await dialog(page)
        .getByLabel("Public repository address")
        .fill("https://github.com/Northwind/Invoices/tree/next/src");
      assert.equal(
        await dialog(page).getByRole("button", { name: "Test an app" }).count(),
        0,
      );
      await dialog(page).getByRole("button", { name: "Continue" }).click();
      await branch.waitFor();
      assert.equal(await branch.inputValue(), "next");
      const again = setup(page);
      await form.getByRole("button", { name: "Start investigation" }).click();
      const second = await (await again).json();
      assert.equal(second.project.id, saved.project.id);
      assert.equal(second.agent.branch, "next");
      assert.equal(second.agent.name, "northwind/invoices (next)");
      assert.equal(second.agent.cronExpression, undefined);
      await form.waitFor({ state: "detached" });

      // Settings ask for no task either. One that came from the API is shown.
      const editor = page.locator("#editor");
      for (const task of [undefined, "Look at the invoices."]) {
        if (task)
          assert.equal(
            (
              await f.call(
                user,
                `/agents/${saved.agent.id}`,
                "PATCH",
                { task },
                workspace || undefined,
              )
            ).status,
            200,
          );
        await page.reload();
        await page.evaluate((hash) => {
          location.hash = hash;
        }, `#agent/${saved.agent.id}`);
        await page.getByRole("button", { name: "Edit agent settings" }).click();
        await editor.getByLabel("Branch").waitFor();
        assert.equal(await editor.locator("#f-task").count(), task ? 1 : 0);
        // A long project name must not push its box out of the window.
        const project = (await editor
          .getByRole("combobox", { name: "Project" })
          .boundingBox())!;
        assert(project.x + project.width <= width);
        if (!task) await shot("settings");
        await page.keyboard.press("Escape");
        await editor.waitFor({ state: "detached" });
      }

      // A running app is a setting of the repository.
      await page.getByRole("button", { name: /^Running app/ }).click();
      const running = page.getByRole("dialog", { name: "Running app" });
      await running.getByLabel("App address").fill("staging.example.com");
      await shot("running-app");
      await running.getByRole("button", { name: "Add app" }).click();
      await running.waitFor({ state: "detached" });
      await page
        .getByRole("button", { name: /^Running app/ })
        .getByText("staging.example.com")
        .waitFor();
      await page.evaluate(() => {
        location.hash = "#agents";
      });
      await page.locator("#new-agent").click();
      await dialog(page)
        .getByRole("button", { name: "northwind/invoices" })
        .first()
        .click();
      await form
        .getByRole("checkbox", { name: "Check bugs in staging.example.com" })
        .click();
      assert.equal(await branch.count(), 0);
      await shot("form-app");
      const tested = setup(page);
      await form.getByRole("button", { name: "Start investigation" }).click();
      const live = await (await tested).json();
      assert.equal(live.project.origin, "https://staging.example.com");
      assert.equal(live.project.sourceRepository, "northwind/invoices");
      assert.equal(live.agent.name, "northwind/invoices (staging.example.com)");
      await form.waitFor({ state: "detached" });

      await page.reload();
      await page.evaluate((hash) => {
        location.hash = hash;
      }, `#agent/${saved.agent.id}`);
      await page.getByRole("button", { name: /^Running app/ }).click();
      await running
        .getByRole("button", { name: "Remove https://staging.example.com" })
        .click();
      await running.waitFor({ state: "detached" });
      await page
        .getByRole("button", { name: /^Running app/ })
        .getByText("None")
        .waitFor();
      assert.deepEqual(errors, []);
      await context.close();
    }),
  );

  // Without a GitHub App, only an address. Also on the narrowest phone.
  {
    const { user, workspace } = await account();
    const { context, page } = await app.page(user, workspace, 390, "dark");
    await withGithub(page, "none");
    await page.setViewportSize({ width: 320, height: 700 });
    await page.reload();
    await page.getByLabel("Public repository", { exact: true }).waitFor();
    assert.equal(
      await page.getByRole("button", { name: "Connect GitHub" }).count(),
      0,
    );
    assert.equal(await sideways(page), 0);
    await oneEdge(page);
    // An outage can be tried again, and nothing typed is lost.
    github.down = true;
    await page
      .getByLabel("Public repository", { exact: true })
      .fill("northwind/invoices");
    await page.getByRole("button", { name: "Continue" }).click();
    await dialog(page).getByText("GitHub did not answer. Try again.").waitFor();
    github.down = false;
    await dialog(page).getByRole("button", { name: "Continue" }).click();
    await dialog(page).getByLabel("Branch").waitFor();
    assert.equal(await sideways(page), 0);
    await context.close();
  }
  // Someone who can only look is not asked to set anything up.
  {
    const { user, workspace } = await account("viewer");
    const { context, page } = await app.page(user, workspace, 1440, "dark");
    await page.getByText("No bugs found yet.").waitFor();
    assert.equal(await page.getByRole("heading", { name: HEADING }).count(), 0);
    const branches = await f.call(
      user,
      "/repositories/branches?repository=northwind/invoices",
      "GET",
      undefined,
      workspace,
    );
    assert.equal(branches.status, 403);
    await context.close();
  }
  console.log("Connecting a repository passed.");
} finally {
  github.restore();
  await app.close();
  await f.close();
}
