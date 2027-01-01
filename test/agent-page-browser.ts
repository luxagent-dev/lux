// E2E for the agent page with a real app and storage. Workers are disabled, so
// nothing contacts a provider. The page must group its settings in decision
// order, keep Run near the top on phones, and make every row do what it says.
// Assignment details read as words, not raw scope values.
// On wide screens the agents list can stay beside the open agent; phones keep the
// full-page agent with a back link.
// Evidence: test-results/agent-page/*.png and ui.json, at phone and desktop
// widths in both themes. The agent, run, and bug are synthetic.
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium, type Page } from "playwright";
import { createLux } from "./local-server.ts";
import { agentSchema, projectSchema } from "../src/domain.ts";
import { repairSettingsSchema } from "../src/repair-plan.ts";
import { checkPage } from "./ui-audit.ts";
import { reviewUnmeasuredContrast } from "./ui-contrast.ts";

const output = "test-results/agent-page";
await mkdir(output, { recursive: true });
const directory = await mkdtemp(join(tmpdir(), "lux-agent-page-"));
const app = await createLux({ directory, worker: false, port: 0 });
const browser = await chromium.launch(
  process.platform === "darwin" ? { channel: "chrome" } : {},
);
const policy = JSON.parse(await readFile("ui-policy.json", "utf8"));
const receipts: unknown[] = [];

const project = app.store.insert(
  "project",
  projectSchema.parse({
    name: "Shop",
    origin: "https://shop.example.test",
  }),
);
const makeAgent = () =>
  app.store.insert(
    "agent",
    agentSchema.parse({
      projectId: project.id,
      name: "Checkout as a new customer",
      task: "Buy a product as a new customer and check that the order total and confirmation are correct.",
      maxMinutes: 15,
      maxCostCents: 200,
    }),
  );

// The loading placeholder has the same label as the button that replaces it.
const fixesOff = /^Automatic fixes\s*Off$/;

async function stubRepairsOff(page: Page) {
  await page.route("**/api/projects/*/repairs", (route) =>
    route.fulfill({
      json: {
        settings: repairSettingsSchema.parse({ enabled: false }),
        attempts: [],
        reviewUrl: null,
      },
    }),
  );
}

async function openAgent(page: Page, id: string) {
  await page.goto(`${app.origin}/#agent/${id}`);
  await page
    .getByRole("heading", { name: "Configuration", exact: true })
    .waitFor();
  await page.locator(".verification-settings:not(:disabled)").waitFor();
  await page
    .locator(".agent-configuration")
    .getByRole("button", { name: fixesOff })
    .waitFor();
}

// Each row opens the place that changes it, and closing returns to the page.
async function opensDialog(page: Page, row: RegExp | string, title: string) {
  await page.getByRole("button", { name: row }).click();
  const dialog = page.getByRole("dialog", { name: title });
  await dialog.waitFor();
  await page.keyboard.press("Escape");
  await dialog.waitFor({ state: "hidden" });
}

try {
  const agent = makeAgent();
  const other = app.store.insert(
    "agent",
    agentSchema.parse({
      projectId: project.id,
      name: "Account settings",
      task: "Change the display name and check that it survives a reload.",
      maxMinutes: 15,
      maxCostCents: 200,
    }),
  );
  const scoped = app.store.insert(
    "agent",
    agentSchema.parse({
      projectId: project.id,
      name: "Sign in only",
      task: "Sign in and check the session.",
      maxMinutes: 1440,
      maxCostCents: 200,
      rules: [
        {
          path: "/account",
          methods: ["GET"],
          purpose: "test",
          effect: "resource",
        },
        {
          path: "/session",
          methods: ["POST", "DELETE"],
          purpose: "support",
          effect: "session",
        },
      ],
    }),
  );
  const run = await app.runner.startRun(agent.id);
  app.store.update("run", run.id, { state: "completed" });
  app.store.insert("finding", {
    projectId: project.id,
    runId: run.id,
    title: "Promo code applies twice at checkout",
    severity: "high",
    status: "confirmed",
    surface: project.origin,
    expected: "The discount applies once.",
    actual: "Each click on Apply takes another 20% off.",
    steps: "Add a product, enter SAVE20, click Apply twice.",
    basis: "A promo code is single use.",
    impact: "Customers can pay far less than the price.",
    suggestedFix: "Ignore repeated codes.",
    evidenceIds: [],
    fingerprint: "promo",
  });

  for (const width of [390, 1440])
    for (const colorScheme of ["light", "dark"] as const) {
      const page = await browser.newPage({
        viewport: { width, height: width === 390 ? 844 : 1000 },
        colorScheme,
        reducedMotion: "reduce",
        ...(width === 390 ? { hasTouch: true } : {}),
      });
      const pageErrors: string[] = [];
      page.on("pageerror", (error) => pageErrors.push(error.message));
      await stubRepairsOff(page);
      if (colorScheme === "light") {
        await page.route(
          "**/api/projects/*/verification",
          (route) =>
            route.fulfill({
              status: 503,
              json: { error: "Verification unavailable." },
            }),
          { times: 1 },
        );
        await page.goto(`${app.origin}/#agent/${agent.id}`);
        const rows = page.getByRole("group", { name: "After it finds a bug" });
        const message = rows.getByText("Verification unavailable.");
        await message.waitFor();
        const label = rows.getByText("Verification", { exact: true });
        const retry = rows.getByRole("button", { name: "Try again" });
        const fixes = rows.getByRole("button", { name: fixesOff });
        await fixes.waitFor();
        const left = (await label.boundingBox())!.x;
        assert.equal((await message.boundingBox())!.x, left);
        assert.equal((await retry.boundingBox())!.x, left);
        assert.equal(
          await fixes.evaluate(
            (row) => getComputedStyle(row, "::before").height,
          ),
          "1px",
        );
        await retry.click();
        await rows.locator(".verification-settings:enabled").waitFor();
        assert.equal((await label.boundingBox())!.x, left);
        assert.equal(await message.count(), 0);
        // The row and dialog both read repairs. Fail only the dialog requests.
        await fixes.waitFor();
        await page.route(
          "**/api/deployments/github",
          (route) =>
            route.fulfill({
              json: { configured: true, installations: [], rules: [] },
            }),
          { times: 1 },
        );
        for (const url of [
          "**/api/projects/*/repairs",
          "**/api/deployments/github",
        ]) {
          await page.route(
            url,
            (route) =>
              route.fulfill({
                status: 503,
                json: { error: "Temporarily unavailable." },
              }),
            { times: 1 },
          );
        }
        const reads = (status: number) =>
          Promise.all(
            ["/repairs", "/deployments/github"].map((path) =>
              page.waitForResponse(
                (response) =>
                  response.url().endsWith(path) && response.status() === status,
              ),
            ),
          );
        const failed = reads(503);
        await fixes.click();
        await failed;
        const dialog = page.getByRole("dialog", { name: "Automatic fixes" });
        const unavailable = dialog.getByText("Temporarily unavailable.");
        await unavailable.waitFor();
        const tryAgain = dialog.getByRole("button", { name: "Try again" });
        const recovered = reads(200);
        await tryAgain.press("Enter");
        await recovered;
        await unavailable.waitFor({ state: "detached" });
        await dialog
          .getByRole("link", { name: "Choose repositories on GitHub" })
          .waitFor();
        for (const label of ["Connect GitHub", "Time limit", "Cost limit"])
          await dialog.getByText(label, { exact: true }).waitFor();
        const save = dialog.getByRole("button", { name: "Save", exact: true });
        await save.waitFor();
        assert(await save.isEnabled());
        await page.keyboard.press("Escape");
        await dialog.waitFor({ state: "hidden" });
      }
      // Assignment details describe the request scope in words, not codes.
      if (width === 1440 && colorScheme === "light") {
        const details = page.locator(".agent-scope-details");
        await openAgent(page, scoped.id);
        // A day-long limit reads in hours, and an agent that never ran says
        // what to do instead of repeating the empty run list.
        await page
          .getByRole("group", { name: "This agent" })
          .getByText("24 hours", { exact: true })
          .waitFor();
        await page
          .locator(".agent-open-bugs")
          .getByText("Run this agent to check for bugs.", { exact: true })
          .waitFor();
        await page.getByRole("button", { name: "Assignment details" }).click();
        await details
          .getByText("Purpose: Support · Write effect: Session", {
            exact: true,
          })
          .waitFor();
        await openAgent(page, agent.id);
        await page.getByRole("button", { name: "Assignment details" }).click();
        await details
          .getByText("Any request on this site", { exact: true })
          .waitFor();
        assert.doesNotMatch(await details.innerText(), /\bresource\b|\/\*/);
        await page.getByRole("button", { name: "Assignment details" }).click();
        receipts.push({ check: "assignment-details-in-words", passed: true });
      }
      await openAgent(page, agent.id);

      // Wide screens list every agent beside the open one; phones go back.
      const list = page.getByRole("navigation", { name: "Agents" });
      const back = page.getByRole("link", { name: "All agents" });
      if (width === 390) {
        assert.equal(await list.count(), 0);
        await back.waitFor();
      } else {
        await page
          .getByRole("button", { name: "Show agents", exact: true })
          .click();
        const selected = list.locator('a[aria-current="page"]');
        await selected.waitFor();
        assert.equal(await back.count(), 0);
        assert.match(await selected.innerText(), /Checkout as a new customer/);
        await list.getByRole("link", { name: /Account settings/ }).waitFor();
      }

      // Settings read in decision order.
      const settings = page.locator(".agent-configuration");
      assert.deepEqual(await settings.locator("h2").allTextContents(), [
        "Configuration",
        "When it runs",
        "After it finds a bug",
      ]);
      assert.deepEqual(
        await settings
          .getByRole("group", { name: "This agent" })
          .locator(".settings-row-label")
          .allTextContents(),
        [
          "Cost limit",
          "Role",
          "Stops at",
          "Time limit",
          "Model",
          "Billing",
          "Runs in",
        ],
      );
      await settings
        .getByRole("button", { name: /^Verification\s*On demand$/ })
        .waitFor();
      await settings
        .getByText("Applies to every agent on https://shop.example.test.", {
          exact: true,
        })
        .waitFor();

      // Run is the header's action; copy and delete close the settings.
      const header = page.locator(".agent-detail-top");
      assert.equal(
        await header.getByRole("button", { name: /Delete|Copy/ }).count(),
        0,
      );
      const runBox = await header
        .getByRole("button", { name: "Run now" })
        .boundingBox();
      assert(runBox && runBox.y + runBox.height < (width === 390 ? 844 : 1000));
      if (width === 390) {
        const editBox = (await header
          .getByRole("button", { name: "Edit agent settings" })
          .boundingBox())!;
        assert.equal(editBox.y, runBox.y);
        assert(Math.abs(editBox.width - runBox.width) <= 1);
        assert(
          runBox.x + runBox.width - editBox.x > 300,
          "Edit and Run span the phone width.",
        );
      }
      assert.deepEqual(
        await settings
          .getByRole("group", { name: "Agent actions" })
          .getByRole("button")
          .allTextContents(),
        ["Copy agent", "Delete agent"],
      );

      await page.mouse.move(0, 0);
      const report = await checkPage(page, policy);
      const contrastProof = await reviewUnmeasuredContrast(
        page,
        report.findings,
      );
      const measured = new Set(contrastProof.map((proof) => proof.selector));
      receipts.push({ width, colorScheme, ...report, contrastProof });
      await writeFile(`${output}/ui.json`, JSON.stringify(receipts, null, 2));
      assert.deepEqual(
        report.findings.filter((finding) => !measured.has(finding.selector)),
        [],
      );
      await page.screenshot({
        path: `${output}/${width}-${colorScheme}.png`,
        fullPage: true,
      });

      if (width === 1440 && colorScheme === "dark") {
        // Choosing another agent replaces the pane and keeps the list.
        const list = page.getByRole("navigation", { name: "Agents" });
        await list.getByRole("link", { name: /Account settings/ }).click();
        await page.waitForURL(new RegExp(`#agent/${other.id}$`));
        await page
          .getByRole("heading", { level: 1, name: "Account settings" })
          .waitFor();
        assert.match(
          await list.locator('a[aria-current="page"]').innerText(),
          /Account settings/,
        );
        // Search narrows the list without leaving the open agent.
        await list
          .getByRole("searchbox", { name: "Search agents" })
          .fill("checkout");
        await list
          .getByRole("link", { name: /Account settings/ })
          .waitFor({ state: "detached" });
        await list
          .getByRole("link", { name: /Checkout as a new customer/ })
          .waitFor();
        await page
          .getByRole("heading", { level: 1, name: "Account settings" })
          .waitFor();
        await settings.getByRole("button", { name: fixesOff }).waitFor();
        await page.screenshot({ path: `${output}/1440-dark-switched.png` });

        // The list width follows a drag, stays within its limits, works from
        // the keyboard, survives a reload and resets on double-click.
        const resizer = page.getByRole("separator", {
          name: "Resize agents list",
        });
        const pane = page.locator(".agent-navigator-pane");
        const paneWidth = async () =>
          Math.round((await pane.boundingBox())!.width);
        // Layout follows the new width on the next frame.
        const widthBecomes = async (width: number) => {
          await page.waitForFunction(
            (width) =>
              Math.round(
                document
                  .querySelector(".agent-navigator-pane")!
                  .getBoundingClientRect().width,
              ) === width,
            width,
          );
          assert.equal(await paneWidth(), width);
          assert.equal(
            await resizer.getAttribute("aria-valuenow"),
            String(width),
          );
        };
        const dragBy = async (distance: number) => {
          const grip = (await resizer.boundingBox())!;
          const x = grip.x + grip.width / 2;
          const y = grip.y + 300;
          await page.mouse.move(x, y);
          await page.mouse.down();
          await page.mouse.move(x + distance, y, { steps: 5 });
          await page.mouse.up();
        };
        await widthBecomes(300);
        await dragBy(100);
        await widthBecomes(400);
        await dragBy(600);
        await widthBecomes(480);
        await page.reload();
        await page
          .getByRole("button", { name: "Show agents", exact: true })
          .click();
        await pane.waitFor();
        await widthBecomes(480);
        await resizer.focus();
        await page.keyboard.press("ArrowLeft");
        await widthBecomes(464);
        await page.keyboard.press("Home");
        await widthBecomes(240);
        await page.keyboard.press("End");
        await widthBecomes(480);
        await resizer.dblclick();
        await widthBecomes(300);
        await page.reload();
        await page
          .getByRole("button", { name: "Show agents", exact: true })
          .click();
        await pane.waitFor();
        await widthBecomes(300);
      }
      if (width === 390 && colorScheme === "dark") {
        await opensDialog(page, /^Verification/, "Verification settings");
        await opensDialog(page, fixesOff, "Automatic fixes");
        await page.getByRole("button", { name: /^Schedule/ }).click();
        await page.getByRole("dialog").waitFor();
        await page.keyboard.press("Escape");
        await page.getByRole("dialog").waitFor({ state: "hidden" });
        await page.getByRole("button", { name: "Copy agent" }).click();
        await page.getByRole("dialog").waitFor();
        await page.keyboard.press("Escape");
        await page.getByRole("dialog").waitFor({ state: "hidden" });

        // Cancel keeps the agent; confirming deletes it.
        const spare = makeAgent();
        await openAgent(page, spare.id);
        await page.getByRole("button", { name: "Delete agent" }).click();
        const confirm = page.getByRole("alertdialog", {
          name: "Delete agent?",
        });
        await confirm.waitFor();
        // The dialog says what deleting removes and nothing else: no empty
        // warning box.
        assert.equal(
          await confirm
            .getByText("Review this action before you continue.")
            .count(),
          0,
        );
        await confirm.getByRole("button", { name: "Cancel" }).click();
        await confirm.waitFor({ state: "hidden" });
        assert(app.store.get("agent", spare.id));
        await page.getByRole("button", { name: "Delete agent" }).click();
        await confirm
          .getByRole("button", { name: "Delete agent", exact: true })
          .click();
        await page.waitForURL(/#agents$/);
        assert.throws(() => app.store.get("agent", spare.id), /not found/);
      }
      assert.deepEqual(pageErrors, []);
      await page.close();
    }
  // The editor's code loads with the agent it edits, not after it.
  {
    const page = await browser.newPage({
      viewport: { width: 1440, height: 1000 },
    });
    await stubRepairsOff(page);
    await page.route("**/api/state*", async (route) => {
      const response = await route.fetch();
      await route.fulfill({
        response,
        json: { ...(await response.json()), bounded: true },
      });
    });
    await openAgent(page, other.id);
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    await page.route(`**/api/agents/${other.id}`, async (route) => {
      await held;
      await route.continue();
    });
    const code = page.waitForRequest("**/chunks/editor-*.js");
    await page.getByRole("button", { name: "Edit agent settings" }).click();
    await code;
    release();
    await page.getByRole("dialog").waitFor();
    receipts.push({ check: "editor-code-with-agent", passed: true });
    await page.close();
  }
  // On hosted Lux, After deployment names the connected repository or Off.
  {
    const page = await browser.newPage({
      viewport: { width: 1440, height: 1000 },
    });
    await stubRepairsOff(page);
    await page.route("**/api/state*", async (route) => {
      const response = await route.fetch();
      await route.fulfill({
        response,
        json: { ...(await response.json()), hosted: true },
      });
    });
    await page.route("**/api/deployments/github", (route) =>
      route.fulfill({
        json: {
          configured: true,
          installations: [{ installation_id: 1, account_login: "acme" }],
          rules: [
            {
              agent_id: scoped.id,
              enabled: true,
              repository_name: "acme/shop",
            },
          ],
        },
      }),
    );
    await openAgent(page, scoped.id);
    await page
      .getByRole("button", { name: /^After deployment\s*acme\/shop$/ })
      .waitFor();
    await page.getByRole("button", { name: /^Schedule/ }).click();
    await page
      .getByRole("heading", { name: "Triggers", exact: true })
      .first()
      .waitFor();
    assert.equal(
      await page
        .getByRole("combobox", { name: "Agent", exact: true })
        .inputValue(),
      scoped.id,
    );
    await page
      .getByRole("button", { name: /^After deployment\s*acme\/shop$/ })
      .waitFor();
    await page.goBack();
    await page.locator(".agent-detail-view").waitFor();
    await page.goto(`${app.origin}/#agent/${other.id}`);
    await page
      .getByRole("button", { name: /^After deployment\s*Off$/ })
      .waitFor();
    receipts.push({ check: "after-deployment-value", passed: true });
    await page.close();
  }
  // The inline creation page uses the same setup handler. A manual save must
  // neither start a run nor opt the project into automatic fixes.
  for (const width of [390, 1440]) {
    const page = await browser.newPage({
      viewport: { width, height: 900 },
      reducedMotion: "reduce",
    });
    page.setDefaultTimeout(8000);
    await stubRepairsOff(page);
    await page.route("**/api/deployments/github", (route) =>
      route.fulfill({
        json: { configured: false, installations: [], rules: [] },
      }),
    );
    await page.route("**/api/repositories/branches?*", (route) =>
      route.fulfill({
        json: {
          repository: "acme/shop",
          defaultBranch: "main",
          branches: ["main", "beta"],
          more: false,
        },
      }),
    );
    const starts: string[] = [];
    page.on("request", (req) => {
      if (
        req.method() === "POST" &&
        /\/(runs|preflight|repairs)$/.test(req.url())
      )
        starts.push(req.url());
    });
    await page.goto(app.origin + "/#agents");
    const search = page.getByRole("searchbox", { name: "Search", exact: true });
    await search.fill("Checkout");
    const link = page
      .locator(".agent-list-copy a")
      .filter({ hasText: agent.name });
    await link.press("Enter");
    await page.locator(".agent-finding-row").waitFor();
    for (const tab of ["Findings", "Runs", "Settings", "Overview"]) {
      await page
        .locator(".agent-tabs")
        .getByText(tab, { exact: true })
        .press("Enter");
      await page
        .locator(`.agent-detail-grid[data-tab="${tab.toLowerCase()}"]`)
        .waitFor();
    }
    await page.goBack();
    await link.waitFor();
    assert.equal(await search.inputValue(), "Checkout");
    assert(await link.evaluate((el) => el === document.activeElement));
    await page.locator("#new-agent").click();
    await page.getByLabel("Public repository address").fill("acme/shop");
    await page.getByRole("button", { name: "Continue", exact: true }).click();
    const field = page.getByLabel("Agent name");
    await field.waitFor();
    const trigger = page.getByLabel("Run on", { exact: true });
    assert.equal(await trigger.inputValue(), "manual");
    await page.getByLabel("Branch").selectOption("beta");
    assert.match(await field.inputValue(), /^acme\/shop \(beta\)/);
    const name = `Checkout on beta ${width}`;
    await field.fill(name);
    await trigger.selectOption("schedule");
    await page.getByRole("button", { name: "Daily", exact: true }).click();
    await page.locator(".schedule-summary").waitFor();
    await trigger.selectOption("manual");
    assert.equal(await page.locator(".schedule-summary").count(), 0);
    await page.getByRole("button", { name: "Limits and permissions" }).click();
    await page.getByLabel("Time limit (minutes)").fill("45");
    const saved = page.waitForResponse("**/api/setup");
    await page
      .getByRole("button", { name: "Create agent", exact: true })
      .click();
    const result = await (await saved).json();
    assert.equal(result.agent?.name, name, JSON.stringify(result));
    assert.equal(result.agent.branch, "beta");
    assert.equal(result.agent.maxMinutes, 45);
    assert.equal(result.agent.cronExpression, undefined);
    assert.equal(result.agent.intervalMinutes, 0);
    await page.getByRole("heading", { name, exact: true }).waitFor();
    assert.deepEqual(starts, []);
    await page.close();
  }
  console.log(
    `Agent page passed on phone/desktop in light/dark; evidence in ${output}.`,
  );
} finally {
  await browser.close();
  await app.close();
}
