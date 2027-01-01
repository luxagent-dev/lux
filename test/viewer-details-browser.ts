import { releaseCases } from "../scripts/test-cases.mjs";
import "./clerk-accounts.ts";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { enterpriseBrowser } from "./enterprise-browser.ts";
import { enterpriseFixture } from "./enterprise-fixture.ts";
import { installLinearFixture } from "./linear-fixture.ts";

const f = await enterpriseFixture("viewer-details");
const app = await enterpriseBrowser(f, "viewer-details");
try {
  const owner = "user_owner_" + randomUUID();
  const company = (
    await f.call(owner, "/workspaces", "POST", { name: "Northwind" })
  ).data.owner as string;
  async function invite(role: "viewer" | "operator") {
    const user = "user_" + role + "_" + randomUUID();
    const invitation = await f.call(
      owner,
      "/workspace/invitations",
      "POST",
      { email: user + "@example.test", role },
      company,
    );
    const joined = await f.call(user, "/workspace/invitations/accept", "POST", {
      token: invitation.data.token,
    });
    assert.equal(joined.status, 200);
    return user;
  }
  const viewer = await invite("viewer"),
    operator = await invite("operator");
  for (const workspace of [company, ""]) {
    const users = workspace ? [viewer, operator, owner] : [owner];
    async function check(
      path: string,
      ready: string,
      controls: string[],
      menu = false,
    ) {
      for (const [user, width] of releaseCases(users, [390, 1440])) {
        const { page, context } = await app.page(
          user,
          workspace,
          width,
          width === 390 ? "light" : "dark",
        );
        let release!: () => void;
        const held = new Promise<void>((resolve) => {
          release = resolve;
        });
        try {
          const holdFixes = user === viewer && controls.includes("Copy agent");
          if (holdFixes)
            await page.route("**/chunks/repairs-*.js", async (route) => {
              await held;
              await route.continue();
            });
          await page.goto(new URL("/#" + path, page.url()).href);
          const main = page.getByRole("main");
          await main.locator(ready).waitFor({ timeout: 8000 });
          const visible = user !== viewer;
          if (path === "findings") {
            await main
              .locator("[data-bug-feed-empty]")
              .waitFor({ timeout: 5000 });
            if (!visible)
              await main
                .getByText("No bugs found yet.", { exact: true })
                .waitFor({ timeout: 5000 });
          }
          for (const name of controls)
            assert.equal(
              await main.getByRole("button", { name, exact: true }).count(),
              visible ? 1 : 0,
              name,
            );
          if (path === "findings" && !controls.length) {
            // Only people who can edit may choose a repository. Only people
            // who manage credentials may connect GitHub.
            const repository = main.getByLabel(/public repository/i);
            const next = main.getByRole("button", {
              name: "Continue",
              exact: true,
            });
            if (visible) await repository.waitFor();
            assert.equal(await repository.count(), visible ? 1 : 0);
            assert.equal(await next.count(), visible ? 1 : 0);
            if (user !== owner)
              assert.equal(
                await main
                  .getByRole("button", {
                    name: "Choose repositories on GitHub",
                  })
                  .count(),
                0,
              );
            if (visible) {
              await page.route("**/api/repositories/branches?*", (route) =>
                route.fulfill({
                  json: {
                    repository: "northwind/invoices",
                    defaultBranch: "main",
                    branches: ["main"],
                    more: false,
                  },
                }),
              );
              await repository.fill("northwind/invoices");
              await next.click();
              await page
                .getByRole("dialog", { name: "New investigation" })
                .getByRole("button", { name: "Start investigation" })
                .waitFor({ timeout: 5000 });
            }
          }
          if (path.startsWith("agent/")) {
            const bugs = main.locator(".agent-open-bugs");
            if (controls.includes("Restore")) {
              await bugs
                .getByRole("link", { name: "View result" })
                .waitFor({ timeout: 5000 });
            } else if (controls.includes("Edit test settings")) {
              if (!visible)
                await main
                  .locator(".agent-configuration")
                  .getByText("17 minutes", { exact: true })
                  .waitFor({ timeout: 5000 });
            } else if (visible) {
              await bugs
                .getByText("Run this agent to check for bugs.", {
                  exact: true,
                })
                .waitFor({ timeout: 5000 });
            } else {
              await main
                .locator(".agent-run-history")
                .getByText("No runs yet.", { exact: true })
                .waitFor({ timeout: 5000 });
              await bugs.waitFor({ state: "detached", timeout: 5000 });
              assert.equal(
                await main.getByText("No runs yet.", { exact: true }).count(),
                1,
              );
            }
            if (holdFixes) {
              const row = main.locator(".agent-fix-summary");
              await row
                .locator(".pending")
                .waitFor({ state: "attached", timeout: 5000 });
              const before = await row.evaluate((el) => ({
                button: el.matches("button"),
                height: el.getBoundingClientRect().height,
              }));
              assert.equal(
                before.button,
                false,
                "The loading row is read-only",
              );
              release();
              await row
                .getByText("Off", { exact: true })
                .waitFor({ timeout: 5000 });
              const height = await row.evaluate(
                (el) => el.getBoundingClientRect().height,
              );
              assert(Math.abs(before.height - height) < 0.5);
            }
            for (const label of [
              "Schedule",
              "After deployment",
              "Verification",
              "Automatic fixes",
            ]) {
              await main
                .getByText(label, { exact: true })
                .waitFor({ timeout: 5000 });
              assert.equal(
                await main
                  .getByRole("button", { name: new RegExp("^" + label) })
                  .count(),
                visible ? 1 : 0,
                label,
              );
            }
          }
          if (controls.includes("Copy agent")) {
            const agentUrl = page.url();
            assert.equal(new URL(agentUrl).hash, "#" + agentPath);
            const [session, state] = await page.evaluate(async () =>
              Promise.all(
                ["/api/workspaces", "/api/state"].map(async (path) => {
                  const response = await fetch(path);
                  if (!response.ok)
                    throw new Error(path + " " + response.status);
                  return response.json();
                }),
              ),
            );
            const role =
              user === viewer
                ? "viewer"
                : user === operator
                  ? "operator"
                  : "admin";
            assert.equal(session.actor, "clerk:" + user);
            assert.equal(session.current, workspace || session.actor);
            assert.equal(
              session.workspaces.find(
                (item: { owner: string }) => item.owner === session.current,
              )?.role,
              role,
            );
            assert.equal(state.hosted, true);
            assert.equal(
              state.agents.find((item: { id: string }) => item.id === agent.id)
                ?.projectId,
              project.id,
            );
            for (const permission of ["admin", "credentials"])
              assert.equal(
                state.permissions?.includes(permission) ?? !workspace,
                user === owner,
                permission,
              );
            if (visible) {
              await main
                .getByRole("button", { name: /^Automatic fixes/ })
                .click();
              await page.waitForURL(
                new URL(
                  "#workspace/automatic-fixes?detail=" + project.id,
                  agentUrl,
                ).href,
              );
              const settings = main.locator(".scoped-settings");
              assert.equal(
                await settings
                  .getByRole("combobox", { name: "Project", exact: true })
                  .inputValue(),
                project.id,
              );
              for (const label of [
                user === owner ? "Connect GitHub" : "Repository",
                "Time limit",
                "Cost limit",
              ])
                await settings
                  .getByText(label, { exact: true })
                  .waitFor({ timeout: 5000 });
              assert.equal(
                await page
                  .getByRole("dialog", { name: "Automatic fixes" })
                  .count(),
                0,
              );
              const save = settings.getByRole("button", {
                name: "Save",
                exact: true,
              });
              const automatic = settings.getByRole("switch", {
                name: "Draft fixes automatically",
                exact: true,
              });
              const hint = settings.getByText(
                "You have read-only access to these settings.",
                { exact: true },
              );
              assert.equal(await save.count(), 0);
              assert.equal(
                await settings
                  .locator("fieldset.fix-settings")
                  .evaluate((field) => field.matches(":disabled")),
                user === operator,
              );
              assert.equal(await automatic.isDisabled(), user === operator);
              if (user === operator) {
                await hint.waitFor({ timeout: 5000 });
              } else {
                assert.equal(await hint.count(), 0);
                assert.equal(await automatic.isChecked(), false);
                await automatic.click();
                assert(await automatic.isChecked());
                await save.waitFor({ timeout: 5000 });
                assert(await save.isEnabled());
                await settings
                  .getByRole("button", { name: "Discard", exact: true })
                  .click();
                assert.equal(await automatic.isChecked(), false);
                assert.equal(await save.count(), 0);
              }
              await page.goBack();
              await page.waitForURL(agentUrl);
              await main.locator(ready).waitFor({ timeout: 5000 });
              await main
                .getByRole("button", { name: /^Automatic fixes\s*Off$/ })
                .waitFor({ timeout: 5000 });
            }
          }
          if (controls.includes("Send"))
            assert.equal(
              await main.getByLabel("Instructions for agent").count(),
              visible ? 1 : 0,
            );
          if (ready === ".budget-recovery") {
            await main
              .getByText("Budget reached", { exact: true })
              .waitFor({ timeout: 5000 });
            await main
              .getByText(/Session saved until/)
              .waitFor({ timeout: 5000 });
            if (visible) {
              await main
                .getByRole("button", {
                  name: "Increase budget and continue",
                  exact: true,
                })
                .click();
              const dialog = page.getByRole("dialog");
              const confirm = dialog.getByRole("button", {
                name: "Set budget and continue",
                exact: true,
              });
              await page.route(
                "**/api/runs/*/budget",
                (route) =>
                  route.fulfill({
                    status: 503,
                    json: { error: "Temporarily unavailable." },
                  }),
                { times: 1 },
              );
              await confirm.focus();
              await page.keyboard.press("Enter");
              await dialog
                .getByRole("alert")
                .filter({ hasText: "Temporarily unavailable." })
                .waitFor();
              assert(
                await confirm.evaluate(
                  (button) => button === document.activeElement,
                ),
              );
            }
          }
          if (menu) {
            await main
              .getByRole("button", { name: "More", exact: true })
              .click();
            await page.getByRole("menuitem", { name: "Export" }).waitFor();
            assert.equal(
              await page
                .getByRole("menuitem", { name: "Edit and rerun" })
                .count(),
              visible ? 1 : 0,
            );
          }
        } finally {
          release();
          await page.unrouteAll({ behavior: "ignoreErrors" });
          await context.unrouteAll({ behavior: "ignoreErrors" });
          await context.close();
        }
      }
    }
    await check("findings", ".finding-inbox[data-inbox-ready]", []);
    const create = async (path: string, body: unknown) => {
      const result = await f.call(
        owner,
        path,
        "POST",
        body,
        workspace || undefined,
      );
      assert(result.status < 300, path);
      return result.data;
    };
    const project = await create("/projects", {
      name: "Shop",
      origin: "https://shop.example.test",
    });
    const agent = await create("/agents", {
      name: "Checkout",
      projectId: project.id,
    });
    await check("findings", ".finding-inbox[data-inbox-ready]", ["Run now"]);
    const agentPath = "agent/" + agent.id;
    await check(agentPath, ".agent-detail-view", [
      "Edit agent settings",
      "Run now",
      "Copy agent",
      "Delete agent",
    ]);
    const id = randomUUID(),
      at = new Date().toISOString();
    const run = {
      id,
      agentId: agent.id,
      projectId: project.id,
      snapshot: { agent, project },
      createdAt: at,
      updatedAt: at,
      completedAt: at,
      state: "failed",
      phase: "done",
      error: "The page did not load.",
    };
    await f.pool.query(
      "INSERT INTO lux_records(owner,kind,id,data) VALUES($1,'run',$2,$3)",
      [workspace || "clerk:" + owner, id, JSON.stringify(run)],
    );
    await check(
      "run/" + id,
      ".run-recovery",
      ["Run again", "Review agent settings"],
      true,
    );
    await create("/agents/" + agent.id + "/organization", {
      action: "archive",
    });
    await check(agentPath, ".agent-detail-banner", ["Restore"]);
    const saved = {
      ...agent,
      id: randomUUID(),
      name: "Saved checkout",
      verificationMaxMinutes: 17,
      nativeRegression: {
        findingId: randomUUID(),
        origin: project.origin,
        expected: "The cart opens.",
        steps: "Open the cart.",
      },
    };
    await f.pool.query(
      "INSERT INTO lux_records(owner,kind,id,data) VALUES($1,'agent',$2,$3)",
      [workspace || "clerk:" + owner, saved.id, JSON.stringify(saved)],
    );
    await check("agent/" + saved.id, ".agent-detail-view", [
      "Edit test settings",
    ]);
    for (const state of ["running", "verifying", "paused"]) {
      const current = {
        ...run,
        id: randomUUID(),
        state,
        completedAt: undefined,
        error: undefined,
        agentId: saved.id,
        snapshot: { agent: saved, project },
        sessionId: randomUUID(),
        remainingMs: 60000,
        budgetPause:
          state === "paused"
            ? {
                at,
                expiresAt: new Date(Date.now() + 3600000).toISOString(),
                maxCostCents: agent.maxCostCents,
              }
            : undefined,
      };
      await f.pool.query(
        "INSERT INTO lux_records(owner,kind,id,data) VALUES($1,'run',$2,$3)",
        [workspace || "clerk:" + owner, current.id, JSON.stringify(current)],
      );
      if (state === "paused")
        await check("run/" + current.id, ".budget-recovery", [
          "Increase budget and continue",
          "Change",
          "Stop and clean up",
        ]);
      else
        await check("run/" + current.id, ".run-outcome", [
          "Pause",
          "Stop and clean up",
          "Send",
        ]);
    }
    await checkRunIssues(workspace);
  }

  // A run's findings offer an issue only to people who can make or link one.
  // Everyone sees an issue that exists, and the report link never moves.
  async function checkRunIssues(workspace: string) {
    const records = workspace || "clerk:" + owner;
    const at = new Date().toISOString();
    const save = async (kind: string, data: object) => {
      const id = randomUUID();
      await f.pool.query(
        "INSERT INTO lux_records(owner,kind,id,data) VALUES($1,$2,$3,$4)",
        [records, kind, id, { id, ...data }],
      );
      return id;
    };
    const seed = async (tracker?: string) => {
      // One site is one project, so each gets its own address.
      const created = await f.call(
        owner,
        "/projects",
        "POST",
        {
          name: "Shop",
          origin: `https://shop-${randomUUID().slice(0, 8)}.example.test`,
        },
        workspace || undefined,
      );
      assert(created.status < 300, JSON.stringify(created.data));
      const project = created.data;
      if (tracker)
        await f.pool.query(
          "INSERT INTO lux_issue_routes(owner,project_id,actor,tracker,destination,label,connection,mode) VALUES($1,$2,$3,$4,'OPS','Operations','fixture','manual')",
          [records, project.id, "clerk:" + owner, tracker],
        );
      const agent = { id: randomUUID(), name: "Checkout", maxMinutes: 30 };
      const run = await save("run", {
        agentId: agent.id,
        projectId: project.id,
        snapshot: { agent, project },
        createdAt: at,
        updatedAt: at,
        completedAt: at,
        state: "completed",
        phase: "done",
        actions: 12,
        verifierSessionIds: [],
        cleanPasses: 0,
      });
      const finding = await save("finding", {
        projectId: project.id,
        runId: run,
        createdAt: at,
        title: "Cart total keeps a removed item",
        severity: "high",
        status: "suspected",
        evidenceIds: [],
        impact: "People pay for an item they removed.",
        expected: "The total drops when an item is removed.",
        actual: "The total stays the same.",
        surface: "/cart",
        steps: "1. Add two items.\n2. Remove one.",
        fingerprint: randomUUID(),
      });
      return { run, finding };
    };
    const see = async (
      label: string,
      { run, finding }: { run: string; finding: string },
      buttons: string[],
      issue?: string,
    ) => {
      for (const user of workspace ? [viewer, operator, owner] : [owner])
        for (const width of [390, 1440]) {
          const { page, context } = await app.page(
            user,
            workspace,
            width,
            width === 390 ? "light" : "dark",
          );
          try {
            let release!: () => void;
            const held = new Promise<void>((resolve) => {
              release = resolve;
            });
            const path = `**/api/findings/${finding}/linear/context`;
            await page.route(path, async (route) => {
              await held;
              await route.fallback();
            });
            const asked = page.waitForRequest(path);
            const answered = page.waitForResponse(path);
            await page.goto(new URL("/#run/" + run, page.url()).href);
            const actions = page.locator(".finding-report-actions");
            const report = actions.getByRole("link", {
              name: "Review report",
            });
            await report.waitFor();
            await asked;
            const left = async () => (await report.boundingBox())!.x;
            const before = await left();
            release();
            await answered;
            await actions.locator(".pending").waitFor({ state: "detached" });
            await page.screenshot({
              path: `${app.output}/run-issue-${label}-${workspace ? (user === viewer ? "viewer" : user === operator ? "operator" : "admin") : "personal"}-${width}.png`,
            });
            const names = await actions
              .getByRole("button")
              .evaluateAll((items) =>
                items.map(
                  (item) =>
                    item.getAttribute("aria-label") || item.textContent.trim(),
                ),
              );
            assert.deepEqual(names, user === viewer ? [] : buttons, label);
            if (issue)
              await actions
                .getByRole("link", { name: issue, exact: true })
                .waitFor();
            if (user === viewer) assert.equal(await left(), before, label);
            assert.equal(
              await page.evaluate(
                () => document.documentElement.scrollWidth > innerWidth,
              ),
              false,
            );
          } finally {
            await page.unrouteAll({ behavior: "ignoreErrors" });
            await context.unrouteAll({ behavior: "ignoreErrors" });
            await context.close();
          }
        }
    };
    await see("connect", await seed(), ["Connect Linear"]);
    const linear = await installLinearFixture({ pool: f.pool, owner: records });
    try {
      await see("create", await seed(), [
        "Create Linear issue",
        "More Linear actions",
      ]);
      await see("linear", await seed("linear"), ["Linear issue"]);
      await see("jira", await seed("jira"), ["Jira issue"]);
      await see("github", await seed("github"), ["GitHub Issues draft"]);
      const inLinear = await seed();
      await f.pool.query(
        "INSERT INTO lux_linear_links(owner,finding_id,issue_id,issue_identifier,issue_url) VALUES($1,$2,$3,'ENG-81','https://linear.app/fieldwork/issue/ENG-81')",
        [records, inLinear.finding, randomUUID()],
      );
      await see("linked-linear", inLinear, [], "Open ENG-81");
      const inJira = await seed("jira");
      await f.pool.query(
        "INSERT INTO lux_jira_links(owner,finding_id,issue_key,issue_url) VALUES($1,$2,'OPS-12','https://fieldwork.atlassian.net/browse/OPS-12')",
        [records, inJira.finding],
      );
      await see("linked-jira", inJira, [], "OPS-12");
    } finally {
      linear.restore();
    }
  }
} finally {
  await app.close();
  await f.close();
}
