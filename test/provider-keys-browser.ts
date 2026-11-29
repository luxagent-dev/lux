import { checkPage } from "./ui-audit.ts";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium } from "playwright";
import { createLux } from "./local-server.ts";
const directory = await mkdtemp(join(tmpdir(), "lux-provider-keys-"));
const app = await createLux({ directory, worker: false, port: 0 });
const browser = await chromium.launch(
  process.platform === "darwin" ? { channel: "chrome" } : {},
);
const policy = JSON.parse(await readFile("ui-policy.json", "utf8"));
const output = "test-results/provider-keys";
await mkdir(output, { recursive: true });
const reports: unknown[] = [];
try {
  for (const provider of ["openai", "anthropic", "google"])
    for (const width of [390, 1440])
      for (const colorScheme of ["light", "dark"] as const) {
        const page = await browser.newPage({
          viewport: { width, height: 960 },
          colorScheme,
        });
        const configured: Record<string, boolean> = {
          openai: false,
          anthropic: false,
          google: false,
        };
        await page.route("**/api/state*", async (route) => {
          const response = await route.fetch();
          await route.fulfill({
            json: {
              ...(await response.json()),
              hosted: true,
              keyPresent: false,
              providerKeys: {
                openai: { configured: false, validated: false },
                anthropic: { configured: false, validated: false },
                google: { configured: false, validated: false },
              },
            },
          });
        });
        let failSave = true;
        let failStatus = true;
        let releaseSave!: () => void;
        const heldSave = new Promise<void>((resolve) => {
          releaseSave = resolve;
        });
        await page.route(
          /\/api\/account\/(?:openai-key|provider-keys\/(?:anthropic|google))$/,
          async (route) => {
            const provider =
              route.request().url().split("/").at(-1) === "openai-key"
                ? "openai"
                : route.request().url().split("/").at(-1)!;
            if (route.request().method() === "GET" && failStatus) {
              failStatus = false;
              await route.fulfill({
                status: 503,
                json: { error: "Key status is temporarily unavailable." },
              });
              return;
            }
            if (route.request().method() === "PUT") {
              assert.equal(
                route.request().postDataJSON().apiKey,
                "synthetic-provider-key",
              );
              if (failSave) {
                failSave = false;
                await heldSave;
                await route.fulfill({
                  status: 409,
                  json: {
                    error:
                      "Stop this provider's runs and finish cleanup before replacing the key.",
                  },
                });
                return;
              }
              configured[provider] = true;
            }
            if (route.request().method() === "DELETE")
              configured[provider] = false;
            await route.fulfill({
              json: {
                configured: configured[provider],
                validated: configured[provider],
                updatedAt: null,
              },
            });
          },
        );
        await page.goto(app.origin);
        await page.evaluate((theme) => {
          document.documentElement.dataset.mode = theme;
        }, colorScheme);
        const open = async () => {
          if (width === 390)
            await page
              .getByRole("button", { name: "More", exact: true })
              .click();
          await page
            .getByRole("button", { name: "Settings", exact: true })
            .click();
          await page
            .getByRole(width === 390 ? "button" : "menuitem", {
              name: "Provider keys",
              exact: true,
            })
            .click();
          await page
            .getByRole("heading", { name: "Provider keys", exact: true })
            .waitFor();
        };
        await open();
        await page
          .getByRole("button", { name: "Retry loading key status" })
          .click();
        await page.getByText("No OpenAI key saved.", { exact: true }).waitFor();
        await page
          .getByLabel("Provider", { exact: true })
          .selectOption(provider);
        const field = page.getByLabel(
          `${provider === "google" ? "Google" : provider === "openai" ? "OpenAI" : "Anthropic"} API key`,
          { exact: true },
        );
        assert.equal(
          await page
            .getByRole("button", { name: "Remove key", exact: true })
            .count(),
          0,
        );
        assert.equal(
          await page
            .getByRole("button", { name: "Validate and save", exact: true })
            .isDisabled(),
          true,
        );
        await field.fill("synthetic-provider-key");
        assert.equal(await field.getAttribute("type"), "password");
        await page
          .getByRole("heading", { name: "Provider keys", exact: true })
          .click();
        const report = await checkPage(page, policy);
        reports.push({
          width,
          colorScheme,
          state: `${provider}-key`,
          ...report,
        });
        assert.deepEqual(report.findings, []);
        await page.screenshot({
          path: `${output}/${provider}-${width}-${colorScheme}.png`,
          fullPage: true,
        });
        await page
          .getByRole("button", { name: "Validate and save", exact: true })
          .click();
        await page
          .getByRole("button", { name: "Validating…", exact: true })
          .waitFor();
        assert.equal(await field.isDisabled(), true);
        assert.equal(
          await page.getByLabel("Provider", { exact: true }).isDisabled(),
          true,
        );
        releaseSave();
        await page
          .getByRole("alert")
          .filter({ hasText: "Stop this provider" })
          .waitFor();
        assert.equal(
          await field.inputValue(),
          "synthetic-provider-key",
          "Failed saves preserve the pasted key for retry",
        );
        const errorReport = await checkPage(page, policy);
        assert.deepEqual(errorReport.findings, []);
        reports.push({
          width,
          colorScheme,
          state: `${provider}-error`,
          ...errorReport,
        });
        await page.screenshot({
          path: `${output}/${provider}-${width}-${colorScheme}-error.png`,
          fullPage: true,
        });
        await page
          .getByRole("button", { name: "Validate and save", exact: true })
          .click();
        await page.getByRole("dialog").waitFor({ state: "hidden" });
        assert(configured[provider]);
        await open();
        await page
          .getByLabel("Provider", { exact: true })
          .selectOption(provider);
        assert.equal(
          await page
            .getByLabel(
              `${provider === "google" ? "Google" : provider === "openai" ? "OpenAI" : "Anthropic"} API key`,
              { exact: true },
            )
            .inputValue(),
          "",
        );
        await page
          .getByRole("button", { name: "Remove key", exact: true })
          .click();
        await page.getByRole("dialog").waitFor({ state: "hidden" });
        assert(!configured[provider]);
        await page.unrouteAll({ behavior: "wait" });
        await page.close();
      }
  await writeFile(
    `${output}/receipt.json`,
    JSON.stringify({ passed: true, syntheticProvider: true, reports }, null, 2),
  );
  console.log(
    "Provider keys: save, reload, and removal passed at both sizes and themes.",
  );
} finally {
  try {
    for (const context of browser.contexts())
      for (const page of context.pages())
        await page.unrouteAll({ behavior: "wait" });
  } finally {
    await browser.close();
    await app.close();
    await rm(directory, { recursive: true, force: true });
  }
}
