import { saveElementPicture } from "./element-picture.ts";
import { openSetting } from "./settings-page.ts";
import { prepareVerification } from "../src/verification.ts";
import { saveNativeCheck } from "../src/native-execution.ts";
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
import { evenText } from "./window-text.ts";
const output = "test-results/pair-finding-verification-head";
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
  for (const width of [390, 1440])
    for (const colorScheme of ["light", "dark"] as const) {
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
        if (state === "review" || state === "advanced-time") {
          await page
            .getByRole("heading", { name: "Verify this finding" })
            .click();
          await page.mouse.move(0, 0);
        }
        await page.screenshot({
          path: `${output}/${width}-${colorScheme}-${state}.png`,
        });
        const subject =
          state === "review" || state === "advanced-time"
            ? page.getByRole("dialog", { name: "Verify this finding" })
            : state === "account-default"
              ? page.locator("#workspace-dialog .verification-advanced")
              : state === "agent-default"
                ? page.locator(".agent-configuration .verification-advanced")
                : null;
        if (subject)
          await saveElementPicture(
            subject,
            `${output}/${width}-${colorScheme}-${state}-detail.png`,
          );
      };
      await page.goto(`${app.origin}/#agent/${agent.id}`);
      await openSetting(page, "Workspace settings");
      const workspace = page.locator("#workspace-dialog");
      await workspace
        .getByText("Advanced verification", { exact: true })
        .click();
      const accountTime = workspace.getByRole("spinbutton", {
        name: "Account verification time (minutes)",
      });
      await accountTime.fill("20");
      await workspace
        .getByRole("button", { name: "Save time default", exact: true })
        .click();
      await workspace
        .getByText("Time default saved.", { exact: true })
        .waitFor();
      await audit("account-default");
      await page.goto(`${app.origin}/#agent/${agent.id}`);
      const agentDefaults = page.locator(".verification-advanced");
      await agentDefaults.locator("summary").click();
      const agentTime = agentDefaults.getByRole("spinbutton", {
        name: "Agent verification time (minutes)",
      });
      await agentTime.fill("12");
      await agentDefaults
        .getByRole("button", { name: "Save time default", exact: true })
        .click();
      await agentDefaults
        .getByText("Time default saved.", { exact: true })
        .waitFor();
      await audit("agent-default");
      await page.goto(`${app.origin}/#finding/${finding.id}`);
      await page.locator(".queue-detail-card").waitFor();
      // A bug nobody has checked again carries no label about it.
      assert.equal(
        await page.getByText(/^(Reported|Suspected|Verified)$/).count(),
        0,
      );
      await audit("reported");
      const countBefore = app.store.list("run").length;
      const more = page.getByRole("button", {
        name: "More actions",
        exact: true,
      });
      const verify = page.getByRole("menuitem", {
        name: "Verify",
        exact: true,
      });
      if (width === 390) {
        await more.tap();
        await verify.tap();
      } else {
        await more.press("Enter");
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
      await dialog.getByText("Advanced", { exact: true }).click();
      const time = dialog.getByRole("spinbutton", {
        name: "Time limit (minutes)",
      });
      assert.equal(await time.inputValue(), "12");
      await time.fill("8");
      assert(
        await dialog
          .getByRole("button", { name: "Start verification", exact: true })
          .isDisabled(),
      );
      await dialog
        .getByRole("button", { name: "Update review", exact: true })
        .click();
      await dialog
        .getByRole("button", { name: "Start verification", exact: true })
        .waitFor({ state: "visible" });
      await page.waitForFunction(
        () =>
          !document.querySelector<HTMLButtonElement>(
            "#verify-finding .verification-actions button:last-child",
          )?.disabled,
      );
      await audit("advanced-time");
      await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
      await dialog.waitFor({ state: "hidden" });
      assert.equal(app.store.list("run").length, countBefore);
      await more.click();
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
      assert.equal(check.snapshot.agent.maxMinutes, 12);
      assert.equal(app.store.list("run").length, countBefore + 1);
      app.store.update("run", check.id, { state: "completed" });
      await page.goto(`${app.origin}/#agent/${agent.id}`);
      await page.getByRole("button", { name: /^Verification/ }).waitFor();
      await page
        .locator(".verification-settings")
        .getByText("On demand", { exact: true })
        .waitFor();
      await page.getByRole("button", { name: /^Verification/ }).click();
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
      await evenText(page, "verification-settings");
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
      const timeDefaults = page.locator(".verification-advanced");
      await timeDefaults.locator("summary").click();
      await timeDefaults
        .getByRole("spinbutton", { name: "Agent verification time (minutes)" })
        .fill("");
      await timeDefaults
        .getByRole("button", { name: "Save time default", exact: true })
        .click();
      await timeDefaults
        .getByText("Time default saved.", { exact: true })
        .waitFor();
      assert.equal(
        app.store.get("agent", agent.id).verificationMaxMinutes,
        undefined,
      );
      await page
        .locator(".verification-settings")
        .getByText("Automatic · $1.00 remaining", { exact: true })
        .waitFor();
      await saveNativeCheck(
        app.store,
        check,
        JSON.stringify({
          status: "still_failing",
          expected: finding.expected,
          actual: "The download still returns HTTP 500.",
          steps: finding.steps,
          evidence: "The separate check received HTTP 500.",
          blockers: [],
        }),
        [],
      );
      await page.goto(`${app.origin}/#run/${check.id}`);
      await page
        .getByRole("heading", { name: "Bug still reproduces", exact: true })
        .waitFor();
      await audit("reproduced-outcome");
      await page.goto(`${app.origin}/#finding/${finding.id}`);
      await page
        .locator(".finding-facts")
        .getByText("Verified", { exact: true })
        .waitFor();
      await audit("verified-outcome");
      // The same check, made by Lux on its own, is the second agent's.
      app.store.update("finding", finding.id, {
        verificationAutoAttemptedAt: check.createdAt,
      });
      await page.reload();
      await page
        .locator(".finding-facts")
        .getByText("Reproduced by a second agent", { exact: true })
        .waitFor();
      await audit("second-agent-reproduced");
      const resolved = await app.runner.startRun(
        agent.id,
        false,
        await prepareVerification(app.store, finding.id),
      );
      await saveNativeCheck(
        app.store,
        resolved,
        JSON.stringify({
          status: "fixed",
          expected: finding.expected,
          actual: "The file downloads.",
          steps: finding.steps,
          evidence: "A file was returned by the download request.",
          blockers: [],
        }),
        [],
      );
      app.store.update("run", resolved.id, { state: "completed" });
      await page.goto(`${app.origin}/#run/${resolved.id}`);
      await page
        .getByRole("heading", { name: "Not reproduced", exact: true })
        .waitFor();
      await audit("not-reproduced-outcome");
      app.store.update("finding", finding.id, {
        verificationAutoAttemptedAt: resolved.createdAt,
      });
      await page.goto(`${app.origin}/#finding/${finding.id}`);
      await page
        .locator(".finding-facts")
        .getByText("A second agent couldn't reproduce this", { exact: true })
        .waitFor();
      await audit("second-agent-not-reproduced");
      app.store.update("finding", finding.id, {
        verificationAutoAttemptedAt: undefined,
      });
      const inconclusive = await app.runner.startRun(
        agent.id,
        false,
        await prepareVerification(app.store, finding.id),
      );
      await saveNativeCheck(
        app.store,
        inconclusive,
        JSON.stringify({
          status: "inconclusive",
          expected: finding.expected,
          actual: "The check could not sign in.",
          steps: "Open the reports page.",
          evidence: "Sign-in requires a one-time code.",
          blockers: ["One-time code unavailable."],
        }),
        [],
      );
      app.store.update("run", inconclusive.id, {
        state: "completed",
        error:
          "Sign-in requires a one-time code. The finding could not be checked.",
      });
      await page.goto(`${app.origin}/#run/${inconclusive.id}`);
      await page
        .getByRole("heading", {
          name: "Verification inconclusive",
          exact: true,
        })
        .waitFor();
      await audit("inconclusive-outcome");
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
