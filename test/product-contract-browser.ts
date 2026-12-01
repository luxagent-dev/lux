import { openManualAgentEditor } from "./agent-actions.ts";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { existsSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { chromium } from "playwright";
import { createLux } from "./local-server.ts";

const directory = await mkdtemp(join(tmpdir(), "lux-contract-"));
const app = await createLux({ directory, worker: false, port: 0 });
const chrome = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const browser = await chromium.launch(
  process.platform === "darwin" && existsSync(chrome)
    ? { executablePath: chrome }
    : {},
);
try {
  const page = await browser.newPage({
    viewport: { width: 1280, height: 900 },
  });
  await page.goto(app.origin + "/#agents");
  await openManualAgentEditor(page);
  await page.getByRole("button", { name: "More options", exact: true }).click();
  await page.getByLabel("Application URL").fill("https://staging.example.test");
  await page
    .locator("#editor")
    .getByLabel("What should Lux test?")
    .fill("Check documented account behavior.");
  await page.getByLabel("Agent name").fill("Account contract");
  await page.getByRole("button", { name: "Import product contract" }).click();
  await page.locator("#contract-file").setInputFiles({
    name: "account.yaml",
    mimeType: "text/yaml",
    buffer: Buffer.from(`openapi: 3.1.0
info:
  title: Account API
  version: 1.0.0
paths:
  /accounts/{id}:
    get:
      summary: Read an account
      responses:
        '200':
          description: The account details
          content:
            application/json:
              schema:
                type: object
                required: [id]
                properties:
                  id:
                    type: integer
        '404':
          description: Account not found
`),
  });
  await page.getByRole("heading", { name: "2 goals found" }).waitFor();
  await page.getByRole("button", { name: "Add selected goals" }).click();
  assert.equal(
    await page.getByLabel("Request path").inputValue(),
    "/accounts/{id}",
  );
  await page.locator("#save-editor").click();
  await page.locator("#editor").waitFor({ state: "hidden" });
  const saved = app.store.list("agent")[0]!;
  assert.equal(saved.expectations.length, 2);
  assert.equal(saved.rules.length, 1);
  assert.equal(
    saved.expectations[0]?.response?.content[0]?.mediaType,
    "application/json",
  );
  assert.equal(
    saved.expectations[0]?.source.location,
    "/paths/~1accounts~1{id}/get/responses/200",
  );
  await page.goto(`${app.origin}/#agent/${saved.id}`);
  await page.getByText("Assignment details", { exact: true }).click();
  await page
    .getByText(
      "Source: account.yaml, /paths/~1accounts~1{id}/get/responses/200",
    )
    .waitFor();
  await page.getByText("View source text").first().click();
  assert(
    (await page.locator(".contract-source").first().innerText()).includes(
      "HTTP 200: The account details",
    ),
  );
  await page.getByText("View response schema").first().click();
  await page.getByText('"required"', { exact: false }).first().waitFor();
  await page.getByRole("button", { name: "Edit agent settings" }).click();
  await page.getByRole("button", { name: "Import product contract" }).click();
  await page.getByLabel("Workflow source name").fill("Sign-in guide");
  await page
    .getByLabel("Documented workflow")
    .fill(
      "Scope: POST /session\nGoal: Sign in\nExpected: HTTP 200 and a session cookie",
    );
  await page.getByRole("button", { name: "Preview workflow goals" }).click();
  await page.getByRole("button", { name: "Add selected goals" }).click();
  await page.locator("#save-editor").click();
  await page.locator("#editor").waitFor({ state: "hidden" });
  const updated = app.store.get("agent", saved.id);
  assert.equal(updated.expectations.length, 3);
  assert.equal(updated.rules.length, 2);
  assert.equal(updated.expectations[2]?.source.location, "lines 1-3");
  await page.setViewportSize({ width: 390, height: 844 });
  await page.reload();
  await page.getByText("Assignment details", { exact: true }).click();
  await page.getByText("Source: Sign-in guide, lines 1-3").waitFor();
  assert.equal(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= innerWidth,
    ),
    true,
  );
  const run = await app.runner.startRun(saved.id);
  assert(run.prompts?.explore.includes("Sign-in guide"));
  assert(run.prompts?.verify.includes("lines 1-3"));
  assert.equal(run.snapshot.agent.expectations.length, 3);
  app.store.insert("evidence", {
    runId: run.id,
    phase: "explore",
    kind: "http",
    contextId: randomUUID(),
    action: { method: "GET", url: "https://staging.example.test/accounts/1" },
    observation: {
      status: 200,
      url: "https://staging.example.test/accounts/1",
      body: '{"id":"wrong"}',
      contractChecks: [
        {
          result: "mismatch",
          source: {
            name: "account.yaml",
            location: "/paths/~1accounts~1{id}/get/responses/200",
          },
          issues: [
            {
              kind: "schema",
              message: "Response /id: must be integer.",
              location:
                "/paths/~1accounts~1{id}/get/responses/200/content/application~1json/schema",
            },
          ],
        },
      ],
    },
  });
  await page.goto(`${app.origin}/#run/${run.id}`);
  await page.getByRole("tab", { name: "Activity", exact: true }).click();
  await page.getByRole("tab", { name: "Evidence", exact: true }).click();
  await page
    .getByText("Contract mismatch · HTTP 200", { exact: false })
    .waitFor();
  await page.locator(".evidence-summary").first().click();
  await page.getByText("Possible contract mismatch").waitFor();
  await page
    .getByText("Response /id: must be integer.", { exact: false })
    .waitFor();
  await page.setViewportSize({ width: 390, height: 844 });
  assert.equal(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= innerWidth,
    ),
    true,
  );
  await page.close();
} finally {
  await browser.close();
  await app.close();
  await rm(directory, { recursive: true, force: true });
}
