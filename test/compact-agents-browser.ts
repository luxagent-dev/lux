import { caseValues } from "../scripts/test-cases.mjs";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium } from "playwright";
import { createLux } from "./local-server.ts";
import { seedRunState } from "./run-fixture.ts";
import { agentSchema, projectSchema } from "../src/domain.ts";
import { repairSettingsSchema } from "../src/repair-plan.ts";
import { checkPage } from "./ui-audit.ts";
import {
  reviewBoxlessControlContrast,
  reviewUnmeasuredContrast,
} from "./ui-contrast.ts";

const output =
  process.env.LUX_COMPACT_ARTIFACTS || "test-results/compact-agents";
await mkdir(output, { recursive: true });
const directory = await mkdtemp(join(tmpdir(), "lux-compact-agents-"));
const app = await createLux({
  directory,
  worker: false,
  port: 0,
  boundedHistory: true,
});
const browser = await chromium.launch(
  process.platform === "darwin" ? { channel: "chrome" } : {},
);
const policy = JSON.parse(await readFile("ui-policy.json", "utf8"));
const reports: unknown[] = [],
  errors: string[] = [];
const before = process.argv.includes("--capture-before");
try {
  const projects = ["northstar", "partners"].map((site) =>
    app.store.insert(
      "project",
      projectSchema.parse({
        name: `${site} storefront`,
        origin: `https://${site}.example.test`,
      }),
    ),
  );
  const names = [
    "Checkout with saved addresses and annual enterprise subscriptions",
    "Password reset and account recovery",
    "Partner invitations and warehouse permissions",
    "Order history and invoice downloads",
  ];
  const agents = names.map((name, i) =>
    app.store.insert(
      "agent",
      agentSchema.parse({
        projectId: projects[i < 2 ? 0 : 1]!.id,
        name,
        role: `customer-${i}`,
        task: `Find reproducible failures in ${name.toLowerCase()}.`,
        maxCostCents: 100,
      }),
    ),
  );
  const runs = [];
  for (const [i, state] of [
    "completed",
    "failed",
    "blocked",
    "paused",
  ].entries()) {
    const run = await app.runner.startRun(agents[i]!.id);
    await seedRunState(
      app.store,
      run.id,
      state as "completed" | "failed" | "blocked" | "paused",
    );
    runs.push(run);
  }
  for (const bounded of [true, false])
    for (const width of caseValues("width", [390, 1440]))
      for (const colorScheme of caseValues("theme", [
        "light",
        "dark",
      ] as const)) {
        if (before && (!bounded || colorScheme === "light")) continue;
        const page = await browser.newPage({
          viewport: { width, height: width === 390 ? 844 : 900 },
          colorScheme,
          reducedMotion: "reduce",
          deviceScaleFactor: 2,
        });
        page.setDefaultTimeout(10000);
        page.on("pageerror", (error) => errors.push(error.message));
        await page.route("**/api/state*", async (route) => {
          const response = await route.fetch();
          await route.fulfill({
            json: {
              ...(await response.json()),
              bounded,
              keyPresent: true,
              providerKeys: {
                openai: { configured: true, validated: true, updatedAt: null },
              },
            },
          });
        });
        await page.route("**/api/projects/*/repairs", (route) =>
          route.fulfill({
            json: {
              settings: repairSettingsSchema.parse({ enabled: false }),
              attempts: [],
              reviewUrl: null,
            },
          }),
        );
        await page.route("**/api/deployments/github", (route) =>
          route.fulfill({ json: { installations: [] } }),
        );
        await page.goto(`${app.origin}/#agents`);
        await page.getByRole("link", { name: names[0], exact: true }).waitFor();
        const prefix = `${bounded ? "bounded" : "local"}-${width}-${colorScheme}`;
        if (before) {
          await page.screenshot({
            path: `${output}/before-${width}.png`,
            animations: "disabled",
          });
          await page.close();
          continue;
        }
        const audit = async (state: string) => {
          const report = await checkPage(page, policy);
          await writeFile(
            `${output}/${prefix}-${state}.json`,
            JSON.stringify(report, null, 2),
          );
          await page.screenshot({
            path: `${output}/state-${prefix}-${state}.png`,
            animations: "disabled",
          });
          const boxless = await reviewBoxlessControlContrast(
            page,
            report.findings,
          );
          const reviewed = new Set(boxless.map((item) => item.selector));
          const proof = await reviewUnmeasuredContrast(
            page,
            report.findings.filter((item) => !reviewed.has(item.selector)),
          );
          proof.forEach((item) => reviewed.add(item.selector));
          reports.push({ prefix, state, ...report, boxless, proof });
          assert.deepEqual(
            report.findings.filter((item) => !reviewed.has(item.selector)),
            [],
            `${prefix} ${state}`,
          );
          assert(
            await page.evaluate(
              () => document.documentElement.scrollWidth <= innerWidth,
            ),
            `${state} overflow`,
          );
        };
        const list = page.getByRole("list", { name: "Agents", exact: true });
        assert.equal(await list.getByRole("listitem").count(), 4);
        assert.equal(
          await page
            .getByLabel("What should Lux test?", { exact: true })
            .count(),
          0,
        );
        for (const name of names)
          assert(
            await list.getByRole("link", { name, exact: true }).isVisible(),
          );
        for (const status of ["Completed", "Failed", "Blocked", "Paused"])
          await list.getByText(status, { exact: true }).waitFor();
        assert.equal(
          await page
            .getByRole("button", { name: "Next agents", exact: true })
            .count(),
          0,
        );
        if (bounded)
          await page
            .getByRole("button", { name: "Refresh", exact: true })
            .click();
        const search = page.getByRole("searchbox", {
          name: "Search",
          exact: true,
        });
        const filter = page.getByRole("combobox", {
          name: "Filter by project",
          exact: true,
        });
        const searchBox = (await search.boundingBox())!,
          filterBox = (await filter.boundingBox())!;
        assert(
          Math.abs(searchBox.y - filterBox.y) < 8,
          "search and project filter share a row",
        );
        await audit("list");
        await page.screenshot({
          path: `${output}/after-${prefix}.png`,
          animations: "disabled",
        });
        if (bounded && width === 390 && colorScheme === "dark")
          await page.screenshot({
            path: `${output}/after-phone-focus.png`,
            clip: { x: 0, y: 0, width: 390, height: 540 },
            animations: "disabled",
          });
        reports.push({
          prefix,
          listHeight: (await list.boundingBox())!.height,
        });
        const actions = list.getByRole("button", {
          name: `Actions for ${names[2]}`,
          exact: true,
        });
        await actions.focus();
        await page.keyboard.press("Enter");
        await page
          .getByRole("menuitem", { name: "Open run", exact: true })
          .waitFor();
        await audit("actions");
        await page.screenshot({
          path: `${output}/actions-${prefix}.png`,
          animations: "disabled",
        });
        await page.keyboard.press("Escape");
        await page.waitForFunction(() =>
          document.activeElement
            ?.getAttribute("aria-label")
            ?.startsWith("Actions for"),
        );
        assert(
          await actions.evaluate(
            (element) => element === document.activeElement,
          ),
        );
        await actions.click();
        await page
          .getByRole("menuitem", { name: "Open run", exact: true })
          .click();
        await page.waitForURL(`**/#run/${runs[2]!.id}`);
        await page.goto(`${app.origin}/#agents`);
        await list
          .getByRole("button", { name: `Actions for ${names[0]}`, exact: true })
          .click();
        await page.getByRole("menuitem", { name: "Edit", exact: true }).click();
        await page.getByRole("dialog").waitFor();
        await page.keyboard.press("Escape");
        await list.getByRole("link", { name: names[0], exact: true }).click();
        await page
          .locator(".agent-assignment")
          .getByText(agents[0]!.task, { exact: true })
          .waitFor();
        await page.goto(`${app.origin}/#agents`);
        await search.fill("no agent matches");
        await page.getByText("No matching agents", { exact: true }).waitFor();
        await page
          .getByRole("button", { name: "Clear search", exact: true })
          .click();
        await list.getByRole("link", { name: names[0], exact: true }).waitFor();
        const create = page.getByRole("button", {
          name: "Create agent",
          exact: true,
        });
        await create.click();
        const prompt = page.getByLabel("What should Lux test?", {
          exact: true,
        });
        await prompt.fill(
          "https://northstar.example.test — checkout discounts",
        );
        await audit("create");
        await page.screenshot({
          path: `${output}/create-${prefix}.png`,
          animations: "disabled",
        });
        await page.keyboard.press("Escape");
        await page.waitForFunction(
          () => document.activeElement?.id === "new-agent",
        );
        assert(
          await create.evaluate(
            (element) => element === document.activeElement,
          ),
        );
        await create.click();
        assert.equal(
          await prompt.inputValue(),
          "https://northstar.example.test — checkout discounts",
        );
        let failPlan = true;
        await page.route("**/api/quickstart/plan", (route) =>
          failPlan
            ? route.fulfill({
                status: 503,
                json: { error: "Planning unavailable. Try again." },
              })
            : route.fulfill({
                json: {
                  prompt: "checkout",
                  project: projectSchema.parse({ origin: projects[0]!.origin }),
                  agent: agentSchema.parse({
                    projectId: projects[0]!.id,
                    name: "Discount checkout",
                    task: "Check discounts.",
                    maxCostCents: 100,
                  }),
                },
              }),
        );
        await page
          .getByRole("button", { name: "Prepare test", exact: true })
          .click();
        await page
          .getByRole("alert")
          .getByText("Planning unavailable. Try again.", { exact: true })
          .waitFor();
        assert.equal(
          await prompt.inputValue(),
          "https://northstar.example.test — checkout discounts",
        );
        await audit("plan error");
        failPlan = false;
        await page
          .getByRole("button", { name: "Prepare test", exact: true })
          .click();
        await page
          .getByRole("heading", { name: "Review test plan", exact: true })
          .waitFor();
        assert.equal(await page.getByRole("dialog").count(), 1);
        await audit("review");
        await page.keyboard.press("Escape");
        assert.equal(
          await prompt.inputValue(),
          "https://northstar.example.test — checkout discounts",
        );
        await page
          .getByRole("button", { name: "Set up manually", exact: true })
          .click();
        await page.getByRole("dialog").waitFor();
        assert.equal(
          await page
            .getByRole("heading", { name: "Create agent", exact: true })
            .count(),
          1,
        );
        await page.keyboard.press("Escape");
        await create.click();
        assert.equal(
          await prompt.inputValue(),
          "https://northstar.example.test — checkout discounts",
        );
        await page.keyboard.press("Escape");
        if (bounded && colorScheme === "dark") {
          let releaseCheck!: () => void;
          const checked = new Promise<void>((resolve) => {
            releaseCheck = resolve;
          });
          let checks = 0,
            starts = 0;
          await page.route("**/api/agents/*/preflight", async (route) => {
            checks++;
            await checked;
            await route.fulfill({
              json: {
                ready: false,
                checks: [
                  {
                    label: "Target access",
                    status: "fail",
                    detail: "Sign in to continue.",
                  },
                ],
              },
            });
          });
          await page.route("**/api/agents/*/runs", (route) => {
            starts++;
            return route.fulfill({
              status: 409,
              json: { error: "No paid runs in this fixture." },
            });
          });
          await list
            .getByRole("button", {
              name: `Actions for ${names[0]}`,
              exact: true,
            })
            .click();
          await page
            .getByRole("menuitem", { name: "Run now", exact: true })
            .click();
          const checking = page.getByRole("button", {
            name: "Checking…",
            exact: true,
          });
          await checking.waitFor();
          assert(await checking.isDisabled());
          await list
            .getByRole("button", {
              name: `Actions for ${names[1]}`,
              exact: true,
            })
            .click();
          assert(
            (await page
              .getByRole("menuitem", { name: "Run now", exact: true })
              .getAttribute("aria-disabled")) === "true",
          );
          await page.keyboard.press("Escape");
          await audit("checking");
          releaseCheck();
          await page.locator("#preflight-dialog").waitFor();
          assert.equal(checks, 1);
          assert.equal(starts, 0);
          assert(await page.locator("#confirm-start").isDisabled());
          await page.keyboard.press("Escape");
          await page.unroute("**/api/agents/*/preflight");
          await create.click();
          await page
            .getByRole("button", { name: "Prepare test", exact: true })
            .click();
          await page
            .getByRole("heading", { name: "Review test plan", exact: true })
            .waitFor();
          let failSave = true;
          await page.route("**/api/quickstart/approve", (route) =>
            failSave
              ? route.fulfill({
                  status: 503,
                  json: { error: "Could not save this test." },
                })
              : route.fulfill({ json: { agent: agents[0] } }),
          );
          await page
            .getByRole("button", { name: "Start run", exact: true })
            .click();
          await page
            .getByRole("alert")
            .getByText("Could not save this test.", { exact: true })
            .waitFor();
          await audit("save error");
          failSave = false;
          await page.route("**/api/agents/*/preflight", (route) =>
            route.fulfill({ json: { ready: false, checks: [] } }),
          );
          await page
            .getByRole("button", { name: "Start run", exact: true })
            .click();
          await page.locator("#preflight-dialog").waitFor();
          assert.equal(await page.locator("#quickstart-review").count(), 0);
          assert.equal(await page.locator("#quickstart-create").count(), 0);
          assert.equal(starts, 0);
          await page.keyboard.press("Escape");
          await create.click();
          assert.equal(await prompt.inputValue(), "");
          await page.keyboard.press("Escape");
          reports.push({
            prefix,
            guardedStarts: true,
            savedPlanHandoff: true,
            draftClearedAfterSave: true,
          });
        }
        await page.evaluate(() => {
          document.documentElement.style.zoom = "2";
        });
        await audit("zoom");
        await page.close();
      }
  if (!before) {
    const page = await browser.newPage({
      viewport: { width: 390, height: 844 },
      colorScheme: "dark",
    });
    await page.route("**/api/state*", async (route) => {
      const response = await route.fetch();
      await route.fulfill({
        json: {
          ...(await response.json()),
          agents: [],
          runs: [],
          projects: [],
        },
      });
    });
    await page.goto(`${app.origin}/#agents`);
    await page
      .getByLabel("What should Lux test?", { exact: true })
      .fill("https://new.example.test");
    assert.equal(
      await page
        .getByRole("button", { name: "Create agent", exact: true })
        .count(),
      0,
    );
    assert.equal(await page.getByRole("dialog").count(), 0);
    await page
      .getByRole("button", { name: "Set up manually", exact: true })
      .click();
    await page.locator("#editor").waitFor();
    await page.keyboard.press("Escape");
    assert.equal(
      await page
        .getByLabel("What should Lux test?", { exact: true })
        .inputValue(),
      "https://new.example.test",
    );
    reports.push({
      state: "empty workspace",
      inlinePromptAndManualEditor: true,
    });
    await page.close();
  }
  assert.deepEqual(errors, []);
} finally {
  await writeFile(
    `${output}/receipt.json`,
    JSON.stringify(
      {
        before,
        source:
          "Synthetic SQLite agents and runs; offline providers; planning responses intercepted; no paid runs",
        command:
          "node --import ./test/offline-openai.ts test/compact-agents-browser.ts",
        errors,
        reports,
      },
      null,
      2,
    ),
  );
  await browser.close();
  await app.close();
  await rm(directory, { recursive: true, force: true });
}
