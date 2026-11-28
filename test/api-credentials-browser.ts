import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, rm, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium } from "playwright";
import { createLux } from "./local-server.ts";
import { projectSchema } from "../src/domain.ts";
import { checkPage } from "./ui-audit.ts";

const directory = await mkdtemp(join(tmpdir(), "lux-api-token-ui-"));
const app = await createLux({ directory, worker: false, port: 0 });
const project = app.store.insert(
  "project",
  projectSchema.parse({ origin: "https://example.test" }),
);
const browser = await chromium.launch();
const output = "test-results/api-credentials";
await mkdir(output, { recursive: true });
const policy = JSON.parse(await readFile("ui-policy.json", "utf8"));
try {
  for (const width of [390, 1440])
    for (const colorScheme of ["light", "dark"] as const) {
      const page = await browser.newPage({
        viewport: { width, height: 960 },
        colorScheme,
      });
      await page.route("**/api/state*", async (route) => {
        const response = await route.fetch();
        const state = await response.json();
        await route.fulfill({ response, json: { ...state, hosted: true } });
      });
      let saved = false;
      await page.route(
        `**/api/projects/${project.id}/api-tokens`,
        async (route) => {
          if (route.request().method() === "PUT") {
            saved = true;
            const data = route.request().postDataJSON();
            assert.deepEqual(data, {
              name: "GitHub test repo",
              value: "ui-test-secret",
              hosts: ["api.github.com"],
            });
            await route.fulfill({
              json: {
                name: data.name,
                hosts: data.hosts,
                variable: "LUX_TARGET_API_TEST",
              },
            });
          } else
            await route.fulfill({
              json: [
                {
                  name: "GitHub test repo",
                  hosts: ["api.github.com"],
                  variable: "LUX_TARGET_API_TEST",
                },
              ],
            });
        },
      );
      await page.goto(app.origin + "/#agents");
      await page.locator("#new-agent").click();
      await page
        .locator("#editor")
        .getByLabel("What should Lux test?")
        .fill("Keep my assignment while selecting a token.");
      await page
        .getByRole("checkbox", { name: "GitHub test repo", exact: true })
        .check();
      assert.equal(
        await page
          .locator("#editor")
          .getByLabel("What should Lux test?")
          .inputValue(),
        "Keep my assignment while selecting a token.",
      );
      await page
        .getByRole("button", { name: "More options", exact: true })
        .click();
      await page.getByLabel("Agent name").fill(`API ${width} ${colorScheme}`);
      const audit = await checkPage(page, policy);
      await writeFile(
        `${output}/audit-${width}-${colorScheme}.json`,
        JSON.stringify(audit, null, 2),
      );
      await page.screenshot({
        path: `${output}/editor-${width}-${colorScheme}.png`,
      });
      await page.locator("#save-editor").click();
      await page.locator("#editor").waitFor({ state: "hidden" });
      assert.deepEqual(app.store.list("agent").at(-1)!.apiCredentials, [
        "GitHub test repo",
      ]);
      await page.screenshot({
        path: `${output}/selection-${width}-${colorScheme}.png`,
      });
      if (width === 390) {
        await page.getByRole("button", { name: "More", exact: true }).click();
        await page
          .getByRole("button", { name: "Settings", exact: true })
          .click();
      } else
        await page
          .getByRole("button", { name: "Settings", exact: true })
          .click();
      await page.getByText("Credentials", { exact: true }).click();
      await page.getByLabel("Credential type", { exact: true }).click();
      await page
        .getByRole("option", { name: "API token", exact: true })
        .click();
      await page.getByLabel("Saved token", { exact: true }).click();
      await page
        .getByRole("option", { name: "GitHub test repo", exact: true })
        .click();
      assert.equal(
        await page.getByLabel("Token name").inputValue(),
        "GitHub test repo",
      );
      assert.equal(
        await page.getByLabel("Allowed API hosts").inputValue(),
        "api.github.com",
      );
      await page.getByLabel("Credential value").fill("ui-test-secret");
      const tokenAudit = await checkPage(page, policy);
      await writeFile(
        `${output}/token-audit-${width}-${colorScheme}.json`,
        JSON.stringify(tokenAudit, null, 2),
      );

      await page.screenshot({
        path: `${output}/token-${width}-${colorScheme}.png`,
      });
      assert.equal(
        tokenAudit.findings.length,
        0,
        JSON.stringify(tokenAudit.findings),
      );
      await page.locator("#save-editor").click();
      await page.locator("#editor").waitFor({ state: "hidden" });
      assert(saved);
      assert.equal(await page.locator('input[type="password"]').count(), 0);
      await page.close();
    }
  await writeFile(
    `${output}/browser.json`,
    JSON.stringify(
      {
        passed: true,
        viewports: [390, 1440],
        themes: ["light", "dark"],
        assignmentPreserved: true,
        selectedNamesSaved: true,
        policyLoaded: Boolean(policy),
      },
      null,
      2,
    ),
  );
} finally {
  await browser.close();
  await app.close();
  await rm(directory, { recursive: true, force: true });
}
