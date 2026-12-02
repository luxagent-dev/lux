import { caseValues } from "../scripts/test-cases.mjs";
import { reviewUnmeasuredContrast } from "./ui-contrast.ts";
import { checkPage } from "./ui-audit.ts";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { join } from "node:path";
import { promisify } from "node:util";
import { mkdtemp, rm, readFile, writeFile, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { chromium } from "playwright";
import { createLux } from "./local-server.ts";
import { agentSchema, projectSchema } from "../src/domain.ts";
import { MODEL_IDS, MODELS } from "../src/models.ts";
const directory = await mkdtemp(join(tmpdir(), "lux-model-ui-"));
const app = await createLux({ directory, port: 0, worker: false });
const browser = await chromium.launch(
  process.platform === "darwin" ? { channel: "chrome" } : {},
);
const policy = JSON.parse(await readFile("ui-policy.json", "utf8"));
const output = "test-results/model-selection/ui";
await mkdir(output, { recursive: true });
const reports: unknown[] = [];
const findings: Error[] = [];
try {
  const project = app.store.insert(
    "project",
    projectSchema.parse({ origin: "https://example.com" }),
  );
  const agent = app.store.insert(
    "agent",
    agentSchema.parse({
      mode: "first",
      projectId: project.id,
      name: "Model selection",
      maxMinutes: 1,
    }),
  );
  const page = await browser.newPage({ hasTouch: true });
  await page.addInitScript(() => {
    document.addEventListener("DOMContentLoaded", () => {
      document.documentElement.dataset.mode = matchMedia(
        "(prefers-color-scheme: dark)",
      ).matches
        ? "dark"
        : "light";
    });
  });
  await page.route("**/api/projects/*/files", (route) =>
    route.fulfill({ json: [] }),
  );
  await page.route("**/api/account/provider-keys", (route) =>
    route.fulfill({ json: { keys: [] } }),
  );
  await page.route("**/api/projects/*/repairs", (route) =>
    route.fulfill({
      json: { settings: { enabled: false }, attempts: [], reviewUrl: null },
    }),
  );
  const settle = async () => {
    await page.mouse.move(0, 0);
    await page.waitForFunction(async () => {
      await document.fonts.ready;
      await new Promise<void>((done) =>
        requestAnimationFrame(() => requestAnimationFrame(() => done())),
      );
      return document
        .getAnimations()
        .filter((a) => a.effect?.getTiming().iterations !== Infinity)
        .every((a) => a.playState === "finished");
    });
  };
  const audit = async (name: string) => {
    if (!name.endsWith("-menu")) {
      const dialog = page.getByRole("dialog");
      await (
        (await dialog.count())
          ? dialog.getByRole("heading").first()
          : page.getByRole("heading", { level: 1 }).first()
      ).click();
    }
    await settle();
    const report = await checkPage(page, policy);
    reports.push({ name, ...report });
    await writeFile(`${output}/${name}.json`, JSON.stringify(report, null, 2));
    await page.screenshot({ path: `${output}/${name}.png`, fullPage: false });
    try {
      const proof = await reviewUnmeasuredContrast(page, report.findings);
      await writeFile(
        `${output}/${name}-contrast.json`,
        JSON.stringify(proof, null, 2),
      );
      const reviewed = new Set(proof.map((item) => item.selector));
      assert.deepEqual(
        report.findings.filter((item) => !reviewed.has(item.selector)),
        [],
      );
    } catch (e) {
      findings.push(e as Error);
    }
  };
  let holdModelSave = false;
  let releaseSave!: () => void;
  let saveStarted!: () => void;
  const saving = new Promise<void>((resolve) => {
    saveStarted = resolve;
  });
  const saved = new Promise<void>((resolve) => {
    releaseSave = resolve;
  });
  await page.route(`**/api/agents/${agent.id}`, async (route) => {
    if (route.request().method() === "PUT" && holdModelSave) {
      saveStarted();
      await saved;
      holdModelSave = false;
    }
    await route.continue();
  });
  let preflightError = false;
  let localWorkerAvailable = false;
  await page.route("**/api/state*", async (route) => {
    const r = await route.fetch({ maxRetries: 1 });
    await route.fulfill({
      json: {
        ...(await r.json()),
        hosted: true,
        availableExecutions: localWorkerAvailable
          ? ["openai_hosted", "local_worker"]
          : ["openai_hosted"],
        prepaid: true,
        keyPresent: true,
        providerKeys: {
          openai: { configured: true, validated: true },
          anthropic: { configured: true, validated: true },
          google: { configured: true, validated: true },
        },
        ready: true,
      },
    });
  });
  await page.route("**/api/agents/*/preflight", async (route) => {
    const saved = app.store.get("agent", agent.id);
    await route.fulfill({
      json: {
        ready: !preflightError,
        model: saved.model || "gpt-6.2-sol",
        checks: [
          {
            label: "OpenAI access",
            status: preflightError ? "fail" : "pass",
            detail: preflightError
              ? "Selected model access is unavailable."
              : `${MODELS[saved.model || "gpt-6.2-sol"].name} is ready.`,
          },
        ],
        reservation: {
          minutes: 11,
          actions: 120,
          maxCostCents: 100,
          remainingAfterRun: 1000,
        },
      },
    });
  });
  for (const width of caseValues("width", [390, 1440]))
    for (const theme of caseValues("theme", ["light", "dark"] as const)) {
      await page.setViewportSize({ width, height: 1000 });
      await page.emulateMedia({ colorScheme: theme });
      await page.evaluate((mode) => {
        document.documentElement.dataset.mode = mode;
      }, theme);
      // Save/reopen/preflight every original choice once. Other sizes/themes
      // exercise the longest provider labels and both pricing-note variants;
      // model-catalog.test.ts covers every alias and complete billing snapshot.
      for (const model of MODEL_IDS.filter((id) =>
        [
          "gpt-6.2-sol",
          "gpt-6.2-astra",
          "gpt-6-luna",
          "gpt-6.1-sol",
          "gpt-6.1-terra",
          "claude-sonnet-5-5",
          "claude-haiku-5-5",
          "gemini-4-hydrogen",
          "gemini-4-carbon",
        ].includes(id),
      )) {
        if (
          !(width === 390 && theme === "light") &&
          ![
            "gpt-6.2-astra",
            "claude-sonnet-5-5",
            "claude-haiku-5-5",
            "gemini-4-hydrogen",
          ].includes(model)
        )
          continue;
        await page.goto(`${app.origin}/#agent/${agent.id}`);
        await page
          .getByRole("button", { name: "Edit agent settings", exact: true })
          .click();
        const control = page.getByRole("combobox", {
          name: "Model",
          exact: true,
        });
        await control.scrollIntoViewIfNeeded();
        await settle();
        await control.focus();
        assert.equal(await control.locator("option").count(), MODEL_IDS.length);
        if (width === 390 && theme === "light" && model === "gpt-6.1-sol") {
          holdModelSave = true;
          await control.selectOption(model);
          await page
            .getByRole("button", { name: "Save settings", exact: true })
            .click();
          await saving;
          assert(
            await page
              .getByRole("button", {
                name: "Run now",
                exact: true,
                includeHidden: true,
              })
              .isDisabled(),
          );
          assert(await control.isDisabled());
          await audit("390-light-saving-model");
          releaseSave();
        } else {
          await control.selectOption(model);
          await page
            .getByRole("button", { name: "Save settings", exact: true })
            .click();
        }
        await page.waitForFunction(
          async ({ url, id, model }) =>
            (await (await fetch(url)).json()).agents.find(
              (a: { id: string }) => a.id === id,
            )?.model === model,
          { url: `${app.origin}/api/state`, id: agent.id, model },
        );
        await page.getByRole("dialog").waitFor({ state: "hidden" });
        await page
          .getByRole("button", { name: "Edit agent settings", exact: true })
          .click();
        await page.waitForFunction(
          ({ model }) => {
            const select = document.querySelector<HTMLSelectElement>(
              ".model-choice select",
            );
            return select?.value === model && !select.disabled;
          },
          { model },
        );
        await audit(`${width}-${theme}-${model}-selected`);
        if (MODELS[model].pricingNote) {
          await page.getByText("Model rates", { exact: true }).click();
          await page
            .getByText(MODELS[model].pricingNote + ".", { exact: true })
            .waitFor();
          await audit(`${width}-${theme}-${model}-rates`);
        }
        assert.equal(app.store.get("agent", agent.id).model, model);
        await page.reload();
        await page
          .getByRole("button", { name: "Run now", exact: true })
          .waitFor();
        // Keep the completed-run fixture so preflight renders the same state.
        // Catalog tests own the model and billing snapshot assertions.
        const run = await app.runner.startRun(agent.id);
        app.store.update("run", run.id, { state: "completed" });
        const checked = page.waitForResponse(
          (response) =>
            response.url().endsWith(`/api/agents/${agent.id}/preflight`) &&
            response.request().method() === "POST",
        );
        await page
          .getByRole("button", { name: "Run now", exact: true })
          .click();
        assert.equal((await (await checked).json()).model, model);
        await page.locator("#preflight-dialog").waitFor();
        assert(await page.locator("#confirm-start").isEnabled());
        assert(
          await page
            .getByText(`${MODELS[model].name} is ready.`, { exact: true })
            .isHidden(),
        );
        await audit(`${width}-${theme}-${model}-preflight`);
        await page.keyboard.press("Escape");
        await page.getByRole("dialog").waitFor({ state: "hidden" });
      }
      preflightError = true;
      await page.getByRole("button", { name: "Run now", exact: true }).click();
      await page
        .getByText("Selected model access is unavailable.", { exact: true })
        .waitFor();
      await audit(`${width}-${theme}-access-error`);
      await page.keyboard.press("Escape");
      preflightError = false;
      await page.goto(`${app.origin}/#agent/${agent.id}`);
      await page
        .getByRole("button", { name: "Edit agent settings", exact: true })
        .click();
      const executionControl = page.getByRole("combobox", {
        name: "Execution",
        exact: true,
      });
      await page
        .getByRole("combobox", { name: "Model", exact: true })
        .scrollIntoViewIfNeeded();
      await audit(`${width}-${theme}-hosted-execution`);
      assert.equal(await executionControl.count(), 0);
      await page.keyboard.press("Escape");
      localWorkerAvailable = true;
      await page.reload();
      await page
        .getByRole("button", { name: "Edit agent settings", exact: true })
        .click();
      await executionControl.selectOption("local_worker");
      await page
        .getByRole("button", { name: "Save settings", exact: true })
        .click();
      await page.waitForFunction(
        async ({ url, id }) =>
          (await (await fetch(url)).json()).agents.find(
            (a: { id: string }) => a.id === id,
          )?.execution === "local_worker",
        { url: `${app.origin}/api/state`, id: agent.id },
      );
      await page.reload();
      await page
        .getByRole("button", { name: "Edit agent settings", exact: true })
        .click();
      await page
        .getByRole("combobox", { name: "Execution", exact: true })
        .waitFor();
      assert.equal(
        await page
          .getByRole("combobox", { name: "Execution", exact: true })
          .inputValue(),
        "local_worker",
      );
      await audit(`${width}-${theme}-local-worker-selected`);
      await page.keyboard.press("Escape");
      localWorkerAvailable = false;
      await page.reload();
      await page
        .getByRole("button", { name: "Edit agent settings", exact: true })
        .click();
      assert.equal(await executionControl.inputValue(), "local_worker");
      await page
        .getByText(
          "Local worker is unavailable here. Choose Hosted sandbox to save this agent.",
          { exact: true },
        )
        .waitFor();
      assert.equal(
        await executionControl
          .locator('option[value="local_worker"]')
          .getAttribute("disabled"),
        "",
      );
      assert.equal(app.store.get("agent", agent.id).execution, "local_worker");
      await executionControl.scrollIntoViewIfNeeded();
      await audit(`${width}-${theme}-unavailable-execution`);

      await page
        .getByRole("combobox", { name: "Execution", exact: true })
        .selectOption("openai_hosted");
      const saveExecution = page.getByRole("button", {
        name: "Save settings",
        exact: true,
      });
      if (width === 390) await saveExecution.tap();
      else await saveExecution.click();
      await page.waitForFunction(
        async ({ url, id }) =>
          (await (await fetch(url)).json()).agents.find(
            (a: { id: string }) => a.id === id,
          )?.execution === "openai_hosted",
        { url: `${app.origin}/api/state`, id: agent.id },
      );
      await page.getByRole("dialog").waitFor({ state: "hidden" });
      if (width === 390) {
        await page
          .getByRole("button", { name: "Edit agent settings", exact: true })
          .tap();
        assert.equal(await executionControl.count(), 0);
        await page.keyboard.press("Escape");
      }
    }
  await writeFile(
    `${output}/report.json`,
    JSON.stringify(
      { functionalPassed: true, states: reports.length, reports },
      null,
      2,
    ),
  );
  if (
    !process.env.LUX_TEST_CASE ||
    (caseValues("width", [390, 1440])[0] === 1440 &&
      caseValues("theme", ["light", "dark"])[0] === "dark")
  )
    try {
      const cli = await promisify(execFile)(
        "bun",
        ["run", "--silent", "lint:ui", "--json"],
        {
          env: {
            ...process.env,
            LUX_UI_URL: `${app.origin}/#agent/${agent.id}`,
          },
          timeout: 60000,
          maxBuffer: 2e6,
        },
      );
      await writeFile(`${output}/lintapple-cli.json`, cli.stdout);
    } catch (e) {
      await writeFile(
        `${output}/lintapple-cli.json`,
        String((e as { stdout?: string }).stdout),
      );
      findings.push(e as Error);
    }
  console.log(
    `Model selection: ${reports.length} states; ${findings.length} UI checks need review.`,
  );
  if (findings.length)
    throw new AggregateError(findings, "Model UI findings remain.");
} finally {
  // Polling may leave an intercepted state request in flight after the last
  // assertion. Drain its handler before closing the page it continues on.
  for (const context of browser.contexts())
    for (const page of context.pages())
      await page.unrouteAll({ behavior: "wait" });
  await browser.close();
  await app.close();
  await rm(directory, { recursive: true, force: true });
}
