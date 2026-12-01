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
const output = "test-results/provider-keys",
  reports: unknown[] = [];
await mkdir(output, { recursive: true });
const policy = JSON.parse(await readFile("ui-policy.json", "utf8"));
try {
  for (const provider of ["openai", "anthropic", "google"])
    for (const width of [390, 1440])
      for (const theme of ["light", "dark"] as const) {
        const label =
          provider === "openai"
            ? "OpenAI"
            : provider === "google"
              ? "Google"
              : "Anthropic";
        const page = await browser.newPage({
          viewport: { width, height: 1050 },
          colorScheme: theme,
          reducedMotion: "reduce",
        });
        await page.route("**/api/state*", async (route) => {
          const response = await route.fetch();
          await route.fulfill({
            json: {
              ...(await response.json()),
              hosted: true,
              keyPresent: false,
              providerKeys: {},
              billingKeys: [],
            },
          });
        });
        let keys: any[] = [],
          failStatus = true,
          failSave = true,
          releaseSave!: () => void;
        const pending = new Promise<void>((resolve) => {
          releaseSave = resolve;
        });
        await page.route(
          /\/api\/account\/(?:provider-keys|provider-key-default)$/,
          async (route) => {
            const request = route.request(),
              method = request.method();
            if (method === "GET" && failStatus) {
              failStatus = false;
              await route.fulfill({
                status: 503,
                json: { error: "Key status is temporarily unavailable." },
              });
              return;
            }
            if (method !== "GET") {
              const body = request.postDataJSON();
              if (method === "PUT" && body.apiKey) {
                assert.equal(body.apiKey, "synthetic-provider-key");
                if (failSave) {
                  failSave = false;
                  await pending;
                  await route.fulfill({
                    status: 409,
                    json: {
                      error: `Stop ${label} runs and finish their cleanup before replacing or removing this key.`,
                    },
                  });
                  return;
                }
                keys = [
                  {
                    provider: body.provider,
                    id: body.id,
                    name: body.name,
                    configured: true,
                    validated: true,
                    isDefault: true,
                    updatedAt: null,
                  },
                ];
              }
              if (method === "DELETE")
                keys = keys.filter(
                  (k) => k.id !== body.id || k.provider !== body.provider,
                );
            }
            await route.fulfill({ json: { keys } });
          },
        );
        await page.goto(app.origin);
        await page.evaluate((value) => {
          document.documentElement.dataset.mode = value;
        }, theme);
        const open = async () => {
          await page
            .getByRole("button", { name: "Settings", exact: true })
            .click();
          await page
            .getByRole(width === 390 ? "button" : "menuitem", {
              name: /^AI provider keys(?:\s|$)/,
            })
            .click();
          await page
            .getByLabel("Provider", { exact: true })
            .selectOption(provider);
          await page.getByLabel("Saved key", { exact: true }).waitFor();
        };
        await page
          .getByRole("button", { name: "Settings", exact: true })
          .click();
        await page
          .getByRole(width === 390 ? "button" : "menuitem", {
            name: /^AI provider keys(?:\s|$)/,
          })
          .click();
        await page
          .getByRole("button", {
            name: "Retry loading key status",
            exact: true,
          })
          .click();
        await page.getByLabel("Saved key", { exact: true }).waitFor();
        await page
          .getByLabel("Provider", { exact: true })
          .selectOption(provider);
        assert.equal(
          await page
            .getByRole("button", { name: "Remove key", exact: true })
            .count(),
          0,
        );
        assert(
          await page
            .getByRole("button", { name: "Validate and save", exact: true })
            .isDisabled(),
        );
        await page.getByLabel("Key name", { exact: true }).fill("123 Acme");
        assert.equal(
          await page.getByLabel("Key alias", { exact: true }).inputValue(),
          "key-123-acme",
        );
        await page.getByLabel("Key name", { exact: true }).fill("Reset");
        assert.equal(
          await page.getByLabel("Key alias", { exact: true }).inputValue(),
          "reset-key",
        );
        await page.getByLabel("Key name", { exact: true }).fill("Acme");
        await page
          .getByLabel(new RegExp(`${label} API key`))
          .fill("synthetic-provider-key");
        const audit = async (state: string) => {
          await page.mouse.move(0, 0);
          const report = await checkPage(page, policy);
          reports.push({ provider, width, theme, state, ...report });
          await page.screenshot({
            path: `${output}/${provider}-${width}-${theme}-${state}.png`,
            fullPage: true,
          });
          assert.deepEqual(report.findings, []);
          const gaps = await page.locator("#openai-form").evaluate((form) => {
            const rows = [...form.children]
              .filter((row) => row.querySelector("input, select"))
              .map((row) => row.getBoundingClientRect());
            return rows
              .slice(1)
              .map((row, index) => row.top - rows[index]!.bottom);
          });
          assert(
            gaps.every((gap) => gap === 16),
            JSON.stringify({ state, gaps }),
          );
        };
        await audit("new");
        await page
          .getByRole("button", { name: "Validate and save", exact: true })
          .click();
        await page
          .getByRole("button", { name: "Saving…", exact: true })
          .waitFor();
        assert(await page.getByLabel("Provider", { exact: true }).isDisabled());
        assert(
          await page.getByLabel(new RegExp(`${label} API key`)).isDisabled(),
        );
        releaseSave();
        await page.locator("#openai-error").waitFor();
        assert.equal(
          await page.getByLabel(new RegExp(`${label} API key`)).inputValue(),
          "synthetic-provider-key",
        );
        await audit("error");
        await page
          .getByRole("button", { name: "Validate and save", exact: true })
          .click();
        await page.locator("#openai-editor").waitFor({ state: "hidden" });
        await open();
        await page.screenshot({
          path: `${output}/reopen-${provider}-${width}-${theme}.png`,
        });
        await writeFile(
          `${output}/reopen-${provider}-${width}-${theme}.txt`,
          await page.locator("body").innerText(),
        );
        assert.equal(
          await page.getByLabel(new RegExp(`${label} API key`)).inputValue(),
          "",
        );
        assert.equal(
          await page
            .getByText("Default billing account.", { exact: true })
            .count(),
          0,
        );
        await audit("saved");
        await page
          .getByRole("button", { name: "Remove key", exact: true })
          .click();
        await page.locator("#openai-editor").waitFor({ state: "hidden" });
        assert.equal(keys.length, 0);
        await page.close();
      }
  await writeFile(
    `${output}/receipt.json`,
    JSON.stringify(
      { passed: true, syntheticAPI: true, states: reports },
      null,
      2,
    ),
  );
  console.log(
    "AI provider keys: load recovery, save retry, busy controls, and removal passed for all providers, sizes and themes.",
  );
} finally {
  await browser.close();
  await app.close();
  await rm(directory, { recursive: true, force: true });
}
