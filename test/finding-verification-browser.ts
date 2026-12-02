// E2E with real app, storage, and replay preparation. Workers are disabled;
// settings and verification starts never contact a provider. UI evidence is
// synthetic Download failure, checked at phone/desktop widths in both themes.
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium } from "playwright";
import { createLux } from "./local-server.ts";
import { agentSchema, projectSchema } from "../src/domain.ts";
import { repairSettingsSchema } from "../src/repair-plan.ts";
import { checkPage } from "./ui-audit.ts";
import { reviewUnmeasuredContrast } from "./ui-contrast.ts";
const output = "test-results/finding-verification";
await mkdir(output, { recursive: true });
const directory = await mkdtemp(join(tmpdir(), "lux-verify-browser-"));
const app = await createLux({ directory, worker: false, port: 0 });
const browser = await chromium.launch(
  process.platform === "darwin" ? { channel: "chrome" } : {},
);
const policy = JSON.parse(await readFile("ui-policy.json", "utf8"));
const receipts: unknown[] = [];
try {
  const project = app.store.insert(
    "project",
    projectSchema.parse({
      name: "Report exports",
      origin: "https://exports.example.test",
    }),
  );
  const agent = app.store.insert(
    "agent",
    agentSchema.parse({
      projectId: project.id,
      name: "Check report downloads",
      mode: "vanilla",
      maxMinutes: 60,
      maxCostCents: 20000,
    }),
  );
  const source = await app.runner.startRun(agent.id);
  app.store.update("run", source.id, {
    state: "completed",
    execution: "openai_hosted",
  });
  const evidence = app.store.insert("evidence", {
    runId: source.id,
    phase: "explore",
    kind: "browser",
    contextId: source.id,
    action: { action: "click" },
    observation: {
      url: project.origin,
      body: "Download request returned HTTP 500.",
    },
  });
  const finding = app.store.insert("finding", {
    projectId: project.id,
    runId: source.id,
    title: "Completed report cannot be downloaded",
    severity: "low",
    status: "suspected",
    surface: project.origin,
    expected: "The report downloads.",
    actual: "HTTP 500.",
    steps: "Click Download on a completed report.",
    basis: "Download promises a file.",
    impact: "Customers cannot retrieve their completed report.",
    suggestedFix: "Return the stored export.",
    evidenceIds: [evidence.id],
    fingerprint: "download",
  });
  for (const width of [390, 1440])
    for (const colorScheme of ["light", "dark"] as const) {
      app.store.update("project", project.id, {
        verificationSettings: {
          enabled: false,
          maxCostCents: 25,
          totalBudgetCents: 100,
        },
        verificationReservedCents: 0,
      });
      const page = await browser.newPage({
        viewport: { width, height: width === 390 ? 844 : 1000 },
        colorScheme,
        reducedMotion: "reduce",
        ...(width === 390 ? { hasTouch: true } : {}),
      });
      const pageErrors: string[] = [];
      page.on("pageerror", (error) => pageErrors.push(error.message));
      await page.route("**/api/projects/*/repairs", (route) =>
        route.fulfill({
          json: {
            settings: repairSettingsSchema.parse({ enabled: false }),
            attempts: [],
            reviewUrl: null,
          },
        }),
      );
      const audit = async (state: string) => {
        await page.mouse.move(0, 0);
        const report = await checkPage(page, policy);
        const contrastProof = await reviewUnmeasuredContrast(
          page,
          report.findings,
        );
        const measured = new Set(contrastProof.map((proof) => proof.selector));
        receipts.push({ width, colorScheme, state, ...report, contrastProof });
        await writeFile(`${output}/ui.json`, JSON.stringify(receipts, null, 2));
        assert.deepEqual(
          report.findings.filter((finding) => !measured.has(finding.selector)),
          [],
        );
        await page.screenshot({
          path: `${output}/${width}-${colorScheme}-${state}.png`,
        });
      };
      await page.goto(`${app.origin}/#finding/${finding.id}`);
      await page.locator(".queue-detail-card").waitFor();
      await page.getByText("Reported", { exact: true }).waitFor();
      await audit("reported");
      const countBefore = app.store.list("run").length;
      await page.getByRole("button", { name: "Actions", exact: true }).click();
      const verify = page.getByRole("button", { name: "Verify", exact: true });
      if (width === 390) await verify.tap();
      else {
        await verify.focus();
        await page.keyboard.press("Enter");
      }
      const dialog = page.getByRole("dialog", { name: "Verify this finding" });
      await dialog.getByText("$0.25", { exact: true }).waitFor();
      assert.equal(
        app.store.list("run").length,
        countBefore,
        "Review does not start paid work.",
      );
      await audit("review");
      await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
      await dialog.waitFor({ state: "hidden" });
      assert.equal(app.store.list("run").length, countBefore);
      await verify.click();
      await dialog.getByText("$0.25", { exact: true }).waitFor();
      app.store.update("project", project.id, {
        verificationSettings: {
          enabled: false,
          maxCostCents: 20,
          totalBudgetCents: 100,
        },
      });
      await dialog
        .getByRole("button", { name: "Start verification", exact: true })
        .click();
      await dialog.getByText(/changed/).waitFor();
      assert.equal(app.store.list("run").length, countBefore);
      await audit("changed-review");
      await dialog.getByRole("button", { name: "Review again" }).click();
      await dialog.getByText("$0.20", { exact: true }).waitFor();
      await dialog
        .getByRole("button", { name: "Start verification", exact: true })
        .click();
      await page.waitForURL(/#run\//);
      const check = app.store
        .list("run")
        .find((r) => r.nativeCheck && r.state !== "completed")!;
      assert(check);
      assert.equal(check.snapshot.agent.maxCostCents, 20);
      assert.equal(app.store.list("run").length, countBefore + 1);
      app.store.update("run", check.id, { state: "completed" });
      await page.goto(`${app.origin}/#agent/${agent.id}`);
      await page
        .getByRole("button", { name: "Edit verification", exact: true })
        .waitFor();
      await page
        .locator(".verification-settings")
        .getByText("On demand", { exact: true })
        .waitFor();
      await page
        .getByRole("button", { name: "Edit verification", exact: true })
        .click();
      const settings = page.getByRole("dialog", {
        name: "Verification settings",
      });
      await settings
        .getByRole("checkbox", { name: "Verify new findings automatically" })
        .check();
      await settings
        .getByRole("spinbutton", { name: "Projected limit per check ($)" })
        .fill("0.20");
      await settings
        .getByRole("spinbutton", {
          name: "Total automatic verification budget ($)",
        })
        .fill("1.00");
      await audit("settings");
      await settings
        .getByRole("button", { name: "Save verification", exact: true })
        .click();
      await settings.waitFor({ state: "hidden" });
      assert.equal(
        app.store.get("project", project.id).verificationSettings?.enabled,
        true,
      );
      assert.equal(
        app.store.list("run").length,
        countBefore + 1,
        "Saving settings starts no check.",
      );
      await page.reload();
      await page
        .locator(".verification-settings")
        .getByText("Automatic · $1.00 remaining", { exact: true })
        .waitFor();
      assert.deepEqual(pageErrors, []);
      await page.close();
    }
  await writeFile(
    `${output}/receipt.json`,
    JSON.stringify(
      {
        passed: true,
        syntheticFixture: true,
        cases: [
          "reported-low",
          "free-review-and-cancel",
          "stale-review-rejected",
          "focused-start",
          "opt-in-settings-persist",
          "touch-and-keyboard",
        ],
        sizes: [390, 1440],
        themes: ["light", "dark"],
      },
      null,
      2,
    ),
  );
  console.log(
    "Verification UI passed on phone/desktop in light/dark themes; review/cancel is free, stale reviews reject starts, focused starts preserve limits, and opt-in settings persist.",
  );
} finally {
  await browser.close();
  await app.close();
  await rm(directory, { recursive: true, force: true });
}
