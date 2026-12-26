import { centsText } from "../src/pricing.ts";
import { openSetting } from "./settings-page.ts";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium } from "playwright";
import { createLux } from "./local-server.ts";
import { reviewUnmeasuredContrast } from "./ui-contrast.ts";
import { checkPage } from "./ui-audit.ts";
import {
  DEFAULT_MODEL,
  MODEL_IDS,
  MODELS,
  PROVIDERS,
  modelProvider,
  type ModelId,
} from "../src/models.ts";

// Visual fixture: real app and picker, hosted account responses intercepted.
// No provider requests, workers, or paid resources are started.
const before = process.argv.includes("--before");
const output = "test-results/model-brand-icons";
const directory = await mkdtemp(join(tmpdir(), "lux-model-brand-icons-"));
const app = await createLux({ directory, port: 0, worker: false });
const browser = await chromium.launch(
  process.platform === "darwin" ? { channel: "chrome" } : {},
);
const policy = JSON.parse(await readFile("ui-policy.json", "utf8"));
const examples = [
  "gemini-4-hydrogen",
  "gpt-6.2-sol",
  "claude-sonnet-5-5",
] as const;
const reports: unknown[] = [];
const pageErrors: string[] = [];
let uiFindingCount = 0;
await mkdir(output, { recursive: true });
try {
  for (const width of [390, 1440, 320, 1024]) {
    for (const theme of ["dark", "light"] as const) {
      const context = await browser.newContext({
        viewport: { width, height: width <= 390 ? 844 : 1000 },
        colorScheme: theme,
        hasTouch: width <= 390,
        isMobile: width <= 390,
        deviceScaleFactor: 2,
        reducedMotion: "reduce",
      });
      const page = await context.newPage();
      page.setDefaultTimeout(10000);
      page.on("pageerror", (error) => pageErrors.push(error.message));
      let savedModel: ModelId = DEFAULT_MODEL;
      await page.route("**/api/state*", async (route) => {
        const response = await route.fetch();
        await route.fulfill({
          json: {
            ...(await response.json()),
            hosted: true,
            ready: true,
            defaultModel: savedModel,
          },
        });
      });
      await page.route("**/api/account", (route) =>
        route.fulfill({
          json: {
            limits: { concurrent_runs: 2, monthly_cents: 300 },
            allowance: { concurrent_runs: 2, monthly_cents: 300 },
            usedCents: 0,
            reservedCents: 0,
            evidenceRetention: { days: 30 },
          },
        }),
      );
      await page.route("**/api/tests", (route) => route.fulfill({ json: [] }));
      await page.route("**/api/account/launch-defaults", async (route) => {
        assert.equal(route.request().method(), "PATCH");
        const body = route.request().postDataJSON();
        assert(MODEL_IDS.includes(body.model));
        savedModel = body.model;
        await route.fulfill({ json: { model: savedModel } });
      });
      // The minimal local-server fixture has an explicit static-file allowlist.
      // Serve the same public assets that Next serves in production.
      await page.route("**/model-providers/*", async (route) => {
        const name = new URL(route.request().url()).pathname.split("/").at(-1)!;
        assert(
          [
            "openai-black.svg",
            "openai-white.svg",
            "claude.svg",
            "gemini.png",
          ].includes(name),
        );
        await route.fulfill({
          path: `public/model-providers/${name}`,
          contentType: name.endsWith(".svg") ? "image/svg+xml" : "image/png",
        });
      });
      const openWorkspace = async () => {
        await openSetting(page, "Workspace settings");
        await page.locator("#workspace-dialog").waitFor();
        await page
          .getByText(
            `${centsText(0)} spent and ${centsText(0)} held for active runs of your ${centsText(300)} monthly limit.`,
            { exact: true },
          )
          .waitFor();
      };
      await page.goto(app.origin);
      const navigation = page.locator(
        width <= 390 ? ".mobile-menu-bar" : ".lux-sidebar",
      );
      await navigation.waitFor();
      await page.evaluate(
        (mode) => (document.documentElement.dataset.mode = mode),
        theme,
      );
      await openWorkspace();
      const control = page.getByRole("combobox", {
        name: "Default model",
        exact: true,
      });
      const inspect = async (stage: string) => {
        await page.evaluate(
          () =>
            new Promise<void>((resolve) =>
              requestAnimationFrame(() =>
                requestAnimationFrame(() => resolve()),
              ),
            ),
        );
        console.log(
          "PROBE",
          width,
          theme,
          stage,
          await control.evaluate((c) => {
            const e = document.activeElement!,
              list = document.querySelector("[role=listbox]");
            const target = document.getElementById(
              c.getAttribute("aria-controls") || "",
            );
            const guards = [
              ...document.querySelectorAll("[data-base-ui-focus-guard]"),
            ];
            return JSON.stringify({
              focus: e.tagName,
              role: e.getAttribute("role"),
              text: e.textContent?.trim().slice(0, 34),
              hidden: !!e.closest("[aria-hidden=true],[inert]"),
              active: target === list && !!target,
              expanded: c.getAttribute("aria-expanded"),
              guardCount: guards.length,
              list: list?.getBoundingClientRect(),
              scroll: document.documentElement.scrollWidth,
            });
          }),
        );
      };
      await control.focus();
      await inspect("closed");
      for (const key of [
        "Enter",
        "ArrowDown",
        "Escape",
        "Tab",
        "Shift+Tab",
        "Enter",
        "Tab",
      ]) {
        await page.keyboard.press(key);
        await inspect(key);
      }
      await page.keyboard.press("Escape");
      await control.focus();
      await page.keyboard.press("Enter");
      await page.getByRole("listbox").waitFor();
      await page.keyboard.press("Shift+Tab");
      await inspect("reverse");
      await page.keyboard.press("Escape");
      if (!(await control.isVisible())) await openWorkspace();
      for (const model of examples) {
        const label = `${MODELS[model].name} (${PROVIDERS[modelProvider(model)]})`;
        await control.scrollIntoViewIfNeeded();
        if (width <= 390) await control.tap();
        else {
          await control.focus();
          await page.keyboard.press("Enter");
        }
        const option = page.getByRole("option", { name: label, exact: true });
        await option.scrollIntoViewIfNeeded();
        assert.equal(
          await page.getByRole("listbox").getByRole("option").count(),
          MODEL_IDS.length,
        );
        if (!before) {
          const icons = await option.locator("img:visible").count();
          assert.equal(icons, 1);
          await option.locator("img:visible").evaluateAll(async (images) => {
            await Promise.all(
              images.map((image) => (image as HTMLImageElement).decode()),
            );
          });
        }
        {
          const name = `${before ? "before" : "after"}-${width}-${theme}-${modelProvider(model)}-menu`;
          const report = await checkPage(page, policy);
          const detail = await page.evaluate(
            (findings) =>
              findings.map((f) => {
                const el = document.querySelector(f.selector)!;
                return f.rule === "text-contrast"
                  ? [
                      !!el.closest("[role=option]"),
                      getComputedStyle(el).pointerEvents,
                      el.getBoundingClientRect().left,
                    ]
                  : [
                      el.tagName,
                      el.hasAttribute("data-base-ui-focus-guard"),
                      el.getAttribute("role"),
                    ];
              }),
            report.findings,
          );
          console.log(
            "PROBE",
            name,
            JSON.stringify([...new Set(detail.map((d) => JSON.stringify(d)))]),
          );
          try {
            const proof = await reviewUnmeasuredContrast(page, report.findings);
            console.log(
              "RATIO",
              name,
              proof.length,
              Math.min(...proof.map((p) => p.ratio)),
            );
          } catch (error) {
            console.log("PROBEFAIL", name, String(error).slice(0, 700));
            throw error;
          }
          reports.push({ name, model, ...report });
          await writeFile(
            `${output}/${name}.json`,
            JSON.stringify(report, null, 2),
          );
          await page.screenshot({
            path: `${output}/${name}.png`,
            animations: "disabled",
          });
          uiFindingCount += report.findings.length;
        }
        if (width <= 390) await option.tap();
        else {
          // Exercise the picker's existing keyboard typeahead and selection.
          await page.keyboard.type(MODELS[model].name);
          await page.keyboard.press("Enter");
        }
        await page.getByRole("listbox").waitFor({ state: "hidden" });
        assert.equal((await control.textContent())?.trim(), label);
        if (!before) {
          await control.locator("img:visible").evaluateAll(async (images) => {
            await Promise.all(
              images.map((image) => (image as HTMLImageElement).decode()),
            );
          });
          assert.equal(await control.locator("img:visible").count(), 1);
          assert.equal(
            await control.locator("img:visible").getAttribute("alt"),
            "",
          );
        }
        const save = page.getByRole("button", {
          name: "Save default model",
          exact: true,
        });
        await save.scrollIntoViewIfNeeded();
        if (width <= 390) await save.tap();
        else await save.click();
        await page.getByText("Default model saved.", { exact: true }).waitFor();
        assert.equal(savedModel, model);
        const form = page.locator(".workspace-model-form");
        await form.scrollIntoViewIfNeeded();
        // Move focus off the field without altering the app's appearance.
        await form.getByRole("heading").click();
        await page.mouse.move(0, 0);
        const name = `${before ? "before" : "after"}-${width}-${theme}-${modelProvider(model)}`;
        const report = await checkPage(page, policy);
        reports.push({ name, model, ...report });
        await writeFile(
          `${output}/${name}.json`,
          JSON.stringify(report, null, 2),
        );
        await page.screenshot({
          path: `${output}/${name}-page.png`,
          animations: "disabled",
        });
        await form.screenshot({
          path: `${output}/${name}.png`,
          animations: "disabled",
        });
        await form.locator(".field-row").screenshot({
          path: `${output}/${name}-control.png`,
          animations: "disabled",
        });
        assert.deepEqual(report.findings, [], name);
        // Saving and reopening must keep the model name and provider mark together.
        await navigation
          .getByRole("link", { name: "Findings", exact: true })
          .click();
        await form.waitFor({ state: "detached" });
        await openWorkspace();
        assert.equal((await control.textContent())?.trim(), label);
      }
      await context.close();
    }
  }
  assert.deepEqual(pageErrors, []);
  await writeFile(
    `${output}/${before ? "before" : "after"}-report.json`,
    JSON.stringify(
      {
        commit: execFileSync("git", ["rev-parse", "HEAD"], {
          encoding: "utf8",
        }).trim(),
        command: `node scripts/build-web.mjs && node test/model-brand-icons-browser.ts${before ? " --before" : ""}`,
        fixture:
          "Local app with intercepted hosted-account responses; no provider usage or workers.",
        portraitReason:
          "Matches the phone layout in the user's reference photo.",
        functionalPassed: true,
        uiPassed: uiFindingCount === 0,
        uiFindingCount,
        pageErrors,
        reports,
      },
      null,
      2,
    ) + "\n",
  );
  console.log(
    `Provider marks: selection and save checks passed; ${reports.length} UI states checked, ${uiFindingCount} findings. Evidence in ${output}.`,
  );
  if (uiFindingCount) process.exitCode = 1;
} finally {
  await browser.close();
  await app.close();
  await rm(directory, { recursive: true, force: true });
}
