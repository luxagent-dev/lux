// Failure cases: the first screen asks for a running app; it offers GitHub where
// Lux has no GitHub App; an address that is no repository opens the form; a
// private repository opens the form instead of saying why it can't; a refused
// address is lost; the form drops the branch, limits or schedule; a linked
// branch isn't chosen; the investigation of a known repository makes a second
// project; a member who is not an admin can't set one up, or is offered a GitHub
// connection that the server refuses; a viewer is asked to set one up; the setup starts at another edge than the title or scrolls sideways; a
// running app needs a project of its own, or can't be removed.
// A link's branch beyond the first 500, or one that is gone, is dropped without a
// word; a save whose answer was lost is repeated; one broken GitHub account hides
// the others; a search claims that nothing matches before it has seen everything;
// the second click of a double click closes the form; the keyboard focus is lost;
// a GitHub address is taken for an app; the full form forgets the chosen app and
// the typed task; a refusal on GitHub or a missing AI key says nothing useful.
// Built dashboard, real handlers and PostgreSQL; sign-in and GitHub are synthetic.
// Evidence: test-results/enterprise/connect-repository-browser.
import { clerkAccountReply } from "./clerk-accounts.ts";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { Page } from "playwright";
import { enterpriseBrowser } from "./enterprise-browser.ts";
import { enterpriseFixture } from "./enterprise-fixture.ts";
import { publicGithub } from "./public-github.ts";
import { enterpriseStorage } from "./enterprise-storage.ts";
import {
  checkInvestigationReceipt,
  recoverInvestigation,
} from "./investigation-recovery.ts";
import { INVESTIGATION_TASK } from "../src/test-defaults.ts";
import { testMatrix } from "../scripts/test-cases.mjs";

const f = await enterpriseFixture("connect-repository");
const storage = await enterpriseStorage(clerkAccountReply);
const github = publicGithub({
  "acme/storefront": ["main", "release"],
  "northwind/invoices": ["main", "next", "release/2.x"],
  "northwind/busy": [
    "main",
    ...Array.from({ length: 600 }, (_, index) => `feature-${index}`),
    "zeta",
  ],
});
const app = await enterpriseBrowser(f, "connect-repository");
const HEADING = "Connect GitHub";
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
      document.querySelector(".connect-main")!.getBoundingClientRect().left +
        parseFloat(
          getComputedStyle(document.querySelector(".connect-main")!)
            .paddingLeft,
        ),
      text(document.querySelector("[data-first-investigation] h2")!),
      ...[
        ...document.querySelectorAll(
          "[data-first-investigation] .connect-action button, [data-first-investigation] label, [data-first-investigation] input, [data-first-investigation] .form-error",
        ),
      ].map((element) => element.getBoundingClientRect().left),
    ];
  });
  assert(edges.length >= 4);
  for (const edge of edges)
    assert(Math.abs(edge - edges[0]!) <= 1, JSON.stringify(edges));
}
const dialog = (page: Page) => page.locator("#new-investigation");
const setup = (page: Page) =>
  page.waitForResponse(
    (response) =>
      response.url().endsWith("/api/setup") &&
      response.request().method() === "POST",
  );

try {
  const operator = await account("operator");
  await checkInvestigationReceipt(f, operator.user, operator.workspace);
  for (const width of [390, 1440]) {
    for (const role of [undefined, "operator"] as const) {
      const { user, workspace } = await account(role);
      await recoverInvestigation(f, app, user, workspace, width);
    }
  }
  await Promise.all(
    (
      [
        ["personal", undefined, 1440, "dark"],
        ["company", "operator", 390, "light"],
        // Every kind of account, width and color scheme is above.
        ...(testMatrix() === "full"
          ? ([
              ["personal", undefined, 390, "light"],
              ["personal", undefined, 390, "dark"],
              ["company", "operator", 390, "dark"],
              ["company", "operator", 1440, "dark"],
            ] as const)
          : []),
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
      // Running tests does not grant permission to connect GitHub.
      const base = new URL(page.url());
      await page.route("**/api/deployments/github", (route) =>
        route.fulfill({ json: connection.offered }),
      );
      let position: number[] | undefined;
      for (const tab of ["checks", "reviews"]) {
        await page.goto(base.origin + base.pathname + "#" + tab);
        const frame = page.locator(
          tab === "checks"
            ? ".checks > .connect-room .connect"
            : ".review-workspace > .connect-room .connect",
        );
        const panel = frame.locator(".connect-main");
        await panel
          .getByRole("heading", {
            name: role ? "GitHub isn’t connected" : "Connect GitHub",
          })
          .waitFor();
        await page.evaluate(() => document.fonts.ready);
        const box = await frame.boundingBox();
        assert(box);
        const dimensions = [box.x, box.y, box.width];
        position ??= dimensions;
        assert.deepEqual(dimensions, position);
        const action = panel.getByRole("button", {
          name: "Choose repositories on GitHub",
        });
        assert.equal(await action.count(), role ? 0 : 1);
        if (!role) {
          const colors = await action.evaluate((button) => {
            const style = getComputedStyle(button);
            return [style.color, style.backgroundColor].map((color) =>
              color.match(/\d+/g)!.slice(0, 3).map(Number),
            );
          });
          const luma = colors.map((rgb) =>
            rgb.reduce(
              (n, c, i) =>
                n +
                [0.2126, 0.7152, 0.0722][i]! *
                  (c <= 10 ? c / 3294.6 : ((c / 255 + 0.055) / 1.055) ** 2.4),
              0,
            ),
          );
          assert(
            (Math.max(...luma) + 0.05) / (Math.min(...luma) + 0.05) >= 4.5,
          );
        }
        assert.equal(await sideways(page), 0);
      }
      await page.route("**/api/deployments/github", (route) =>
        route.fulfill({ json: connection.connected }),
      );
      let left: number | undefined;
      for (const [title, problem] of [
        ["No repositories chosen", ""],
        ["Reconnect GitHub", "Reconnect GitHub in Settings."],
        [
          "Lux needs more access",
          "GitHub refused access. Check what Lux may use in your GitHub settings.",
        ],
      ] as const) {
        await page.route("**/api/deployments/github/repositories?*", (route) =>
          route.fulfill(
            problem
              ? { status: 409, json: { error: problem } }
              : { json: { repositories: [], hasMore: false } },
          ),
        );
        await page.reload();
        const frame = page.locator(".connect-main");
        const heading = frame.getByRole("heading", {
          name: title,
          exact: true,
        });
        await heading.waitFor();
        const box = await heading.boundingBox();
        assert(box);
        left ??= box.x;
        assert.equal(box.x, left);
        assert.equal(await frame.getByRole("button").count(), role ? 0 : 1);
        if (role)
          await frame
            .getByText(
              "Ask a workspace administrator to change the connection.",
            )
            .waitFor();
        await page.unroute("**/api/deployments/github/repositories?*");
      }
      await page.unroute("**/api/deployments/github");
      await page.goto(base.href);
      await page.reload();

      // The first screen: GitHub, or a public address. No running app.
      await page
        .getByRole("heading", {
          name: role ? "GitHub isn’t connected" : HEADING,
        })
        .waitFor();
      const connect = page.getByRole("button", {
        name: "Choose repositories on GitHub",
      });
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

      // Try again returns to the repository picker in the same workspace.
      const restart = page.locator("[data-connection-restart]");
      const retry = restart.getByRole("button", { name: "Try again" });
      const callback = new URL(page.url());
      callback.searchParams.set("github", "restart");
      await page.goto(callback.href);
      await restart.waitFor();
      await page.locator("#first-repository").waitFor();
      assert.doesNotMatch(page.url(), /github=/);
      assert.equal(await retry.count(), role ? 0 : 1);
      assert.equal(await connect.count(), 0);
      assert.equal(await sideways(page), 0);
      await restart
        .getByRole("button", { name: "Close notice" })
        .press("Enter");
      await restart.waitFor({ state: "hidden" });
      await oneEdge(page);
      if (!role) {
        // Agents without an agent offers GitHub only in the notice too.
        await page.goto(
          new URL("/?github=restart&restartFrom=agents#agents", page.url())
            .href,
        );
        await retry.waitFor();
        await page.locator("#first-repository").waitFor();
        assert.equal(await connect.count(), 0);
        await page.goto(callback.href);
        const path = "**/api/integrations/github/start*";
        await page.route(path, (r) => r.fulfill({ status: 204 }), { times: 1 });
        const [request] = await Promise.all([
          page.waitForRequest(path),
          retry.click(),
        ]);
        assert.equal(
          new URL(request.url()).searchParams.get("returnTo"),
          "repositories",
        );
        await page.reload();
      }
      await page.locator("#first-repository").waitFor();
      assert.equal(await restart.count(), 0);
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
        assert.match((await leaving).url(), /returnTo=first-findings/);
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

      // Both GitHub actions return to Create agent. Keep the Agents
      // restart hint separate from the repository picker below.
      if (!role) {
        await page.goto(new URL("/#agents", page.url()).href);
        for (const [state, name] of [
          ["offered", "Choose repositories on GitHub"],
          ["connected", "Change access"],
        ] as const) {
          await withGithub(page, state);
          await page.locator("#new-agent").click();
          const [request] = await Promise.all([
            page.waitForRequest("**/api/integrations/github/start*"),
            form.getByRole("button", { name }).click(),
          ]);
          const query = new URL(request.url()).searchParams;
          assert.equal(query.get("returnTo"), "create-agent");
          assert.equal(query.get("restartFrom"), "agents");
          await page
            .getByRole("main")
            .getByRole("link", { name: "Agents", exact: true })
            .click();
          await form.waitFor({ state: "detached" });
        }
        await page.goto(
          new URL("/?github=restart&restartFrom=agents#agents", page.url())
            .href,
        );
        await retry.waitFor();
        assert.equal(new URL(page.url()).search, "");
        const [again] = await Promise.all([
          page.waitForRequest("**/api/integrations/github/start*"),
          retry.click(),
        ]);
        const params = new URL(again.url()).searchParams;
        assert.equal(params.get("returnTo"), "repositories");
        assert.equal(params.get("restartFrom"), "agents");
      }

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
      await form.getByLabel("Run on", { exact: true }).selectOption("now");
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
      await form.getByLabel("Run on", { exact: true }).selectOption("now");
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

  // The ways in which setting up goes wrong.
  await Promise.all(
    (testMatrix() === "full" ? [1440, 390] : [390]).map(async (width) => {
      const { user, workspace } = await account();
      const { context, page } = await app.page(user, workspace, width, "dark");
      page.setDefaultTimeout(15_000);
      const shot = (name: string) =>
        page.screenshot({ path: `${app.output}/${name}-${width}.png` });
      const origin = new URL(page.url()).origin;
      const agents = async () => (await f.call(user, "/state")).data.agents;
      const form = dialog(page);
      const branch = form.getByLabel("Branch");
      const open = async (address: string) => {
        await page.evaluate(() => {
          location.hash = "#agents";
        });
        const add = page.locator("#new-agent");
        const first = page.locator("#first-repository");
        await add.or(first).first().waitFor();
        if (await first.count()) {
          await first.fill(address);
          await page.getByRole("button", { name: "Continue" }).click();
          return;
        }
        await add.click();
        await form.getByLabel("Public repository address").fill(address);
        await form.getByRole("button", { name: "Continue" }).click();
      };
      await context.route("**/api/deployments/github", (route) =>
        route.fulfill({
          json: {
            ...connection.connected,
            installations: [
              { installation_id: 7, account_login: "northwind" },
              { installation_id: 8, account_login: "contoso" },
            ],
          },
        }),
      );
      let broken = true;
      await context.route(
        "**/api/deployments/github/repositories?*",
        (route) => {
          const url = new URL(route.request().url());
          if (url.searchParams.get("installationId") === "8")
            return broken
              ? route.fulfill({
                  status: 429,
                  json: {
                    error:
                      "GitHub is limiting requests from Lux. Try again in 12 minutes.",
                  },
                })
              : route.fulfill({
                  json: {
                    repositories: [
                      { id: 90, full_name: "contoso/store", private: false },
                    ],
                    hasMore: false,
                  },
                });
          const second = url.searchParams.get("page") === "2";
          return route.fulfill({
            json: {
              repositories: Array.from({ length: 6 }, (_, index) => ({
                id: (second ? 20 : 10) + index,
                full_name: `northwind/${second ? "second" : "first"}-${index}`,
                private: false,
              })),
              hasMore: !second,
            },
          });
        },
      );

      // The code of the form loads on the first click. The second click of a
      // double click then lands beside the window that says so.
      await page.goto(`${origin}/#findings`);
      await page.reload();
      await page.locator("#first-repository").fill("northwind/invoices");
      await page.getByRole("button", { name: "Continue" }).dblclick();
      await branch.waitFor();
      // The form replaced the button that had the focus.
      await page.waitForFunction(
        () =>
          document.activeElement?.textContent?.includes("northwind/invoices") &&
          !!document.activeElement.closest(".investigation-repository"),
      );
      await page.keyboard.press("Tab");
      assert.equal(
        await page.evaluate(() => document.activeElement?.textContent),
        "Change",
      );

      // One account answers, the other says why it can't.
      await page.keyboard.press("Enter");
      await form.getByRole("button", { name: "northwind/first-0" }).waitFor();
      const failure = form.getByText(
        "Lux can't list the repositories of contoso. GitHub is limiting requests from Lux. Try again in 12 minutes.",
      );
      await failure.scrollIntoViewIfNeeded();
      await shot("broken-account");
      broken = false;
      await form.getByRole("button", { name: "Try again" }).click();
      await form.getByRole("button", { name: "contoso/store" }).waitFor();
      assert.equal(await failure.count(), 0);
      const search = form.getByLabel("Search GitHub repositories");
      await search.fill("second-3");
      await form
        .getByText(
          "None of the first 7 repositories match. Load more to search the rest.",
        )
        .waitFor();
      await shot("search-more");
      await form.getByRole("button", { name: "More repositories" }).click();
      await form.getByRole("button", { name: "northwind/second-3" }).waitFor();
      await search.fill("nowhere");
      await form.getByText("No matching repositories.").waitFor();
      await page.keyboard.press("Escape");
      await form.waitFor({ state: "detached" });

      // A branch that is gone, in a small repository too.
      await open("https://github.com/northwind/invoices/tree/gone");
      await form
        .getByText(
          "northwind/invoices has no branch named gone. Lux will read main unless you choose another.",
        )
        .waitFor();
      assert.equal(await branch.inputValue(), "");
      assert.equal(await sideways(page), 0);
      await shot("missing-branch");
      await branch.selectOption("next");
      assert.equal(await form.locator("#missing-branch").count(), 0);
      await page.keyboard.press("Escape");
      await form.waitFor({ state: "detached" });

      // The last of 602 branches. The answer to the save is lost once.
      await open("https://github.com/northwind/busy/tree/zeta");
      await branch.waitFor();
      assert.equal(await branch.inputValue(), "zeta");
      let lost = 0;
      await context.route("**/api/setup", async (route) => {
        if (lost++) return route.fallback();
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
      const start = form.getByRole("button", { name: "Start investigation" });
      await start.click();
      const retrySave = form.getByRole("button", { name: "Try again" });
      await retrySave.waitFor();
      assert.equal((await agents()).length, 1);
      await shot("lost-answer");
      await retrySave.click();
      await page.getByRole("button", { name: "Open investigation" }).click();
      await form.waitFor({ state: "detached" });
      const [only, ...others] = await agents();
      assert.equal(others.length, 0);
      assert.equal(only.branch, "zeta");
      await page.keyboard.press("Escape");

      // Other settings after a lost answer are not a second investigation.
      lost = 0;
      await page.goto(`${origin}/#agents`);
      await page.reload();
      await open("northwind/invoices");
      await form.getByLabel("Run on", { exact: true }).selectOption("now");
      await start.click();
      await retrySave.waitFor();
      await page.locator(".agent-create header a").click();
      await form.waitFor({ state: "detached" });
      await open("northwind/invoices");
      await form
        .getByRole("button", { name: "Limits and permissions" })
        .click();
      await form.getByLabel("Cost limit (USD)").fill("9");
      await start.click();
      const recovered = form.filter({
        has: page.getByRole("heading", { name: "Investigation saved" }),
      });
      await recovered.getByText("9.00", { exact: true }).waitFor();
      assert.equal((await agents()).length, 2);
      await page
        .getByRole("link", { name: "Agents", exact: true })
        .first()
        .click();
      await form.waitFor({ state: "detached" });

      // An app is not a page on GitHub.
      const invoices = (await agents()).find(
        (agent: { name: string }) => agent.name === "northwind/invoices",
      );
      await page.goto(`${origin}/#agent/${invoices.id}`);
      await page.getByRole("button", { name: /^Running app/ }).click();
      const running = page.getByRole("dialog", { name: "Running app" });
      for (const address of [
        "https://github.com/northwind/web",
        "www.github.com",
      ]) {
        await running.getByLabel("App address").fill(address);
        await running.getByRole("button", { name: "Add app" }).click();
        await running
          .getByText("Enter an address like https://staging.example.com.")
          .waitFor();
      }
      await running.getByLabel("App address").fill("staging.example.com");
      await running.getByRole("button", { name: "Add app" }).click();
      await running.waitFor({ state: "detached" });
      await f.call(user, "/projects", "POST", {
        origin: "https://github.com/northwind/newest",
      });

      // The full form keeps the app and the task that were chosen before it.
      await page.goto(`${origin}/#agents`);
      await page.reload();
      await page.locator("#new-agent").click();
      await form.getByRole("button", { name: "Test an app" }).click();
      await page.getByLabel("What should Lux test?").fill("Pay an invoice");
      await page.getByRole("button", { name: "staging.example.com" }).click();
      await page.getByRole("button", { name: "Set up manually" }).click();
      const editor = page.locator("#editor");
      assert.equal(
        await editor.locator("#f-task").inputValue(),
        "Pay an invoice",
      );
      await editor
        .getByRole("combobox", { name: "Project" })
        .getByText("staging.example.com")
        .waitFor();
      await shot("manual");
      await context.close();
    }),
  );

  // Saying no on GitHub, or a connection that fails, returns to the same page.
  {
    const { user, workspace } = await account();
    const { context, page } = await app.page(user, workspace, 390, "dark");
    await withGithub(page, "offered");
    const { origin } = new URL(page.url());
    for (const [outcome, message] of [
      ["failed", "GitHub didn’t connect. Try again."],
      ["cancelled", ""],
    ]) {
      await page.goto(`${origin}/?github=${outcome}#findings`);
      if (message) await page.getByText(message).waitFor();
      else
        assert.equal(await page.getByText(/request was cancelled/).count(), 0);
      await page
        .getByRole("button", { name: "Choose repositories on GitHub" })
        .waitFor();
      assert.doesNotMatch(page.url(), /github=/);
    }
    await page.screenshot({ path: `${app.output}/cancelled-390.png` });
    await context.close();
  }
  // An operator can't add an AI key, so Lux says who can.
  {
    const { user, workspace } = await account("operator");
    const { context, page } = await app.page(user, workspace, 390, "dark");
    await withGithub(page, "none");
    await page.reload();
    await page.locator("#first-repository").fill("northwind/invoices");
    await page.getByRole("button", { name: "Continue" }).click();
    await dialog(page)
      .getByRole("button", { name: "Start investigation" })
      .click();
    await page
      .getByText("Ask an admin to add a key for OpenAI, then run this agent.")
      .waitFor();
    await page.screenshot({ path: `${app.output}/operator-key-390.png` });
    await context.close();
  }

  // Without a GitHub App, only an address. Also on the narrowest phone.
  {
    const { user, workspace } = await account();
    const { context, page } = await app.page(user, workspace, 390, "dark");
    await withGithub(page, "none");
    await page.setViewportSize({ width: 320, height: 700 });
    await page.reload();
    await page.getByLabel("Public repository", { exact: true }).waitFor();
    assert.equal(
      await page
        .getByRole("button", { name: "Choose repositories on GitHub" })
        .count(),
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
    // A link can't open the form for them either.
    await page.goto(
      `${new URL(page.url()).origin}/?github=repositories#findings`,
    );
    await page
      .getByText("Ask an admin or an operator to start an investigation.")
      .waitFor();
    assert.equal(await dialog(page).count(), 0);
    await context.close();
  }
  console.log("Connecting a repository passed.");
} finally {
  github.restore();
  await app.close();
  await storage.close();
  await f.close();
}
