// Browser → production Next API → disposable PostgreSQL. No provider calls.
import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import type { Page } from "playwright";
import { PostgresStore } from "../src/postgres.ts";
import { agentSchema, projectSchema } from "../src/domain.ts";
import { MODEL_IDS } from "../src/models.ts";
import { Runner } from "../src/runner.ts";
import { checkPage } from "./ui-audit.ts";
import { reviewUnmeasuredContrast } from "./ui-contrast.ts";

export async function verifyModelCommands(page: Page, store: PostgresStore) {
  const output = "test-results/model-commands/browser";
  await mkdir(output, { recursive: true });
  const policy = JSON.parse(await readFile("ui-policy.json", "utf8"));
  const project = await store.insert(
    "project",
    projectSchema.parse({ origin: "https://models.example.com" }),
  );
  const agent = await store.insert(
    "agent",
    agentSchema.parse({
      projectId: project.id,
      name: "Checkout tests",
      task: "Find one bug",

      maxMinutes: 3,
      maxCostCents: 25,
    }),
  );
  const saved = (
    await store.query(
      "SELECT settings FROM lux_launch_defaults WHERE owner=$1",
      [store.owner],
    )
  ).rows[0].settings;
  const receipts: unknown[] = [];
  const run = await new Runner(store).startRun(agent.id);
  await store.update("run", run.id, { state: "blocked" });
  const originalRun = await store.get("run", run.id);
  const audit = async (name: string) => {
    const report = await checkPage(page, policy);
    // The modal can prevent automatic background measurement on wrapped text.
    // Keep raw findings and independently verify only unresolved command text.
    const unmeasured = report.findings.filter(
      (finding) =>
        finding.rule === "text-contrast" && finding.status === "unresolved",
    );
    for (const finding of unmeasured)
      assert(
        await page
          .locator(finding.selector)
          .evaluate((el) => !!el.closest(".advanced-command")),
      );
    const contrastProof = await reviewUnmeasuredContrast(page, unmeasured);
    await writeFile(
      `${output}/${name}.json`,
      JSON.stringify({ ...report, contrastProof }, null, 2),
    );
    await page.screenshot({ path: `${output}/${name}.png` });
    assert.deepEqual(
      report.findings.filter((finding) => !unmeasured.includes(finding)),
      [],
      name,
    );
    receipts.push({ name, report, contrastProof });
  };
  try {
    for (const width of [1440, 390])
      for (const colorScheme of ["light", "dark"] as const) {
        await page.setViewportSize({ width, height: 900 });
        await page.emulateMedia({ colorScheme });
        await page.evaluate((theme) => {
          document.documentElement.dataset.mode = theme;
        }, colorScheme);
        await page.keyboard.press("Control+k");
        const input = page.getByRole("textbox", { name: "Advanced command" });
        const execute = async (text: string, expected: string) => {
          await input.fill(text);
          await input.press("Enter");
          await page
            .locator(".command-result")
            .filter({ hasText: expected })
            .waitFor();
          await input.waitFor({ state: "visible" });
          assert.equal(await input.isDisabled(), false);
        };
        await page.getByText("Syntax", { exact: true }).click();
        await audit(`${width}-${colorScheme}-syntax`);
        await page.getByText("Syntax", { exact: true }).click();
        await execute("models", "gemini-2.5-flash-lite");
        const listed = await page.locator(".command-result").innerText();
        for (const id of MODEL_IDS) assert(listed.includes(id), id);
        await audit(`${width}-${colorScheme}-models`);
        await execute(
          'model "Checkout tests" claude-sonnet-5-5',
          "Claude Sonnet 5.5 for future runs",
        );
        const changed = await store.get("agent", agent.id);
        assert.equal(changed.model, "claude-sonnet-5-5");
        assert.equal(changed.maxMinutes, 3);
        assert.equal(changed.maxCostCents, 25);
        assert.deepEqual(await store.get("run", run.id), originalRun);
        await audit(`${width}-${colorScheme}-agent-model`);
        await execute(
          "default-model gemini-4-hydrogen",
          "Gemini 4 Hydrogen (Google)",
        );
        assert.deepEqual(
          (
            await store.query(
              "SELECT settings FROM lux_launch_defaults WHERE owner=$1",
              [store.owner],
            )
          ).rows[0].settings,
          { ...saved, model: "gemini-4-hydrogen" },
        );
        await audit(`${width}-${colorScheme}-default-model`);
        await execute("default-model", "Gemini 4 Hydrogen (Google)");
        await execute("default-model reset", "GPT-6.2 Sol (OpenAI)");
        const { model: _model, ...other } = saved;
        assert.deepEqual(
          (
            await store.query(
              "SELECT settings FROM lux_launch_defaults WHERE owner=$1",
              [store.owner],
            )
          ).rows[0].settings,
          other,
        );
        await audit(`${width}-${colorScheme}-reset`);
        await input.fill('model "Checkout tests" unknown-model');
        await input.press("Enter");
        await page
          .getByRole("alert")
          .filter({ hasText: "Unknown model" })
          .waitFor();
        assert.equal(
          await input.inputValue(),
          'model "Checkout tests" unknown-model',
        );
        assert.equal(
          (await store.get("agent", agent.id)).model,
          "claude-sonnet-5-5",
        );
        await audit(`${width}-${colorScheme}-error`);
        await page
          .getByRole("button", { name: "Close Command", exact: true })
          .click();
      }
    await writeFile(
      `${output}/receipt.json`,
      JSON.stringify(
        {
          command:
            "LUX_TEST_DATABASE_URL=<disposable database> node test/hosted-browser.ts",
          paidCalls: 0,
          models: MODEL_IDS.length,
          modelChangedDuringBlockedRun: true,
          receipts,
        },
        null,
        2,
      ),
    );
  } finally {
    await store.query(
      "UPDATE lux_launch_defaults SET settings=$2 WHERE owner=$1",
      [store.owner, JSON.stringify(saved)],
    );
    await store.query("DELETE FROM lux_records WHERE owner=$1 AND id=ANY($2)", [
      store.owner,
      [agent.id, project.id, run.id],
    ]);
    await page.evaluate(() => {
      document.documentElement.dataset.mode = "dark";
    });
    await page.emulateMedia({ colorScheme: "light" });
    await page.setViewportSize({ width: 1440, height: 960 });
  }
}
