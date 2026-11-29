import { checkPage } from "./ui-audit.ts";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, writeFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { tmpdir } from "node:os";
import { chromium } from "playwright";
import { createLux } from "./local-server.ts";
import { projectSchema, agentSchema } from "../src/domain.ts";
const directory = await mkdtemp(join(tmpdir(), "lux-repair-ui-"));
const app = await createLux({ directory, port: 0, worker: false });
const project = app.store.insert(
  "project",
  projectSchema.parse({ name: "Shop", origin: "https://shop.example" }),
);
const agent = app.store.insert(
  "agent",
  agentSchema.parse({
    mode: "first",
    projectId: project.id,
    name: "Find shop bugs",
  }),
);
const { repairSettingsSchema } = await import("../src/repair-plan.ts");
let settings = repairSettingsSchema.parse({ enabled: false });
let attempts: any[] = [];
let fail = false;
let created = 0;
const source = await app.runner.startRun(agent.id);
app.store.update("run", source.id, { state: "completed" });
const finding = app.store.insert("finding", {
  runId: source.id,
  projectId: project.id,
  status: "confirmed",
  severity: "medium",
  title: "Keep the latest selected palette",
  surface: "/",
  basis: "Latest user choice",
  expected: "Green remains selected",
  actual: "Red replaces green",
  steps: "Paste red, then green",
  evidenceIds: [],
  fingerprint: "fixture",
  assertion: { field: "body", operator: "contains", value: "green" },
});
const original = app.server.listeners("request")[0] as any;
app.server.removeAllListeners("request");
app.server.on("request", async (req, res) => {
  if (req.url?.startsWith(`/api/projects/${project.id}/repairs`)) {
    if (req.method === "PUT") {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      if (fail) {
        res.writeHead(409, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            error: "Connect GitHub with repository write access.",
          }),
        );
        return;
      }
      settings = repairSettingsSchema.parse(
        JSON.parse(Buffer.concat(chunks).toString()),
      );
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(
      JSON.stringify({
        settings,
        attempts,
        reviewUrl: "#reviews",
      }),
    );
    return;
  }
  if (req.url === `/api/findings/${finding.id}/repair`) {
    created++;
    attempts = [
      {
        id: source.id,
        state: "queued",
        repair: { findingId: finding.id, revision: 1 },
      },
    ];
    res.writeHead(201, { "content-type": "application/json" });
    res.end(JSON.stringify({ id: source.id }));
    return;
  }
  if (req.url === "/api/reviews/repositories") {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(
      JSON.stringify({
        repositories: [{ id: 1, full_name: "acme/shop" }],
        hasMore: false,
      }),
    );
    return;
  }
  if (req.url === "/api/deployments/github") {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(
      JSON.stringify({
        installations: [{ installation_id: 42, account_login: "gholtzap" }],
      }),
    );
    return;
  }
  return original(req, res);
});
const output = "artifacts/repair/ui";
await mkdir(output, { recursive: true });
const browser = await chromium.launch(
  process.platform === "darwin" ? { channel: "chrome" } : {},
);
const reports: any[] = [];
// Lintapple is resolved from the installed CLI package without adding a dependency.
const policy = JSON.parse(await readFile("ui-policy.json", "utf8"));
try {
  for (const width of [390, 1440])
    for (const theme of ["light", "dark"] as const) {
      const context = await browser.newContext({
        viewport: { width, height: 900 },
        colorScheme: theme,
      });
      const page = await context.newPage();
      await page.goto(app.origin + `/#agent/${agent.id}`);
      await page
        .getByRole("button", { name: "Configure fixes", exact: true })
        .click();
      await page
        .getByRole("heading", { name: "Automatic fixes", exact: true })
        .first()
        .waitFor();
      await page.getByRole("button", { name: "Refresh fixes" }).waitFor();
      await page.waitForLoadState("networkidle");
      const audit = async (state: string) => {
        await page.mouse.move(0, 0);
        const report = await checkPage(page, policy);
        reports.push({ width, theme, state, ...report });
        await writeFile(
          `${output}/${width}-${theme}-${state}.json`,
          JSON.stringify(report, null, 2),
        );
        await page.screenshot({
          path: `${output}/${width}-${theme}-${state}.png`,
          fullPage: true,
        });
        assert.deepEqual(report.findings, []);
      };
      await audit("disabled");
      await page
        .getByRole("checkbox", {
          name: "Create draft PRs for new confirmed bugs",
        })
        .check();
      await page.getByLabel("Repository").selectOption("acme/shop");
      await page.getByRole("button", { name: "Build and checks" }).click();
      await page.getByLabel("Check scripts").fill("test, typecheck");
      await page.getByLabel("Minutes per fix").fill("5");
      await page.getByLabel("Projected cost limit per fix (USD)").fill("0.50");
      const savedSettings = page.waitForResponse(
        (response) =>
          response.request().method() === "PUT" &&
          new URL(response.url()).pathname ===
            `/api/projects/${project.id}/repairs`,
      );
      await page.getByRole("button", { name: "Save fix settings" }).click();
      assert.equal((await savedSettings).status(), 200);
      await page
        .locator('.repair-settings button[type="submit"]:enabled')
        .waitFor();
      await page
        .locator(".repair-settings")
        .evaluate((form) => form.scrollIntoView({ block: "start" }));
      assert.equal(settings.enabled, true);
      assert.equal(settings.repository, "acme/shop");
      assert.deepEqual(settings.checkScripts, ["test", "typecheck"]);
      assert.equal(settings.maxMinutes, 5);
      assert.equal(settings.maxCostCents, 50);
      await audit("enabled");
      await page
        .getByRole("combobox", { name: "GitHub account" })
        .selectOption("42");
      await audit("account-selection");
      fail = true;
      await page.getByRole("button", { name: "Save fix settings" }).click();
      await page
        .getByRole("alert")
        .filter({ hasText: "Connect GitHub" })
        .waitFor();
      await audit("access-error");
      fail = false;
      attempts = [
        {
          id: agent.id,
          state: "completed",
          repair: { findingId: project.id, repository: "acme/shop" },
          result: {
            number: 123,
            url: "https://github.com/acme/shop/pull/123",
            state: "draft",
            commit: "a".repeat(40),
          },
        },
      ];
      await page.getByRole("button", { name: "Refresh fixes" }).click();
      await page.getByRole("link", { name: "PR #123" }).waitFor();
      assert.equal(
        await page
          .getByRole("link", { name: "Review fix" })
          .getAttribute("href"),
        "/reviews/acme/shop/pull/123",
      );
      await audit("draft");
      attempts = [];
      await page.goto(app.origin + `/#finding/${finding.id}`);
      await page
        .getByRole("button", { name: "Create draft fix", exact: true })
        .waitFor();
      await audit("finding-ready");
      await page
        .getByRole("button", { name: "Fix settings", exact: true })
        .click();
      await page.getByLabel("Projected cost limit per fix (USD)").fill("0.75");
      await page
        .getByRole("button", { name: "Refresh fixes", exact: true })
        .click();
      await page
        .locator('.repair-settings button[type="submit"]:enabled')
        .waitFor();
      assert.equal(
        await page
          .getByLabel("Projected cost limit per fix (USD)")
          .inputValue(),
        "0.75",
      );
      assert(
        await page
          .getByText("5-minute limit · $0.50 projected cost limit", {
            exact: true,
          })
          .isVisible(),
      );
      await page
        .getByRole("button", { name: "Fix settings", exact: true })
        .click();
      await page
        .getByRole("button", { name: "Create draft fix", exact: true })
        .click();
      await page.getByText("Queued", { exact: true }).waitFor();
      assert(created > 0);
      await audit("finding-queued");
      attempts = [
        {
          id: source.id,
          state: "failed",
          repair: { findingId: finding.id, revision: 1 },
          error: "The regression still fails.",
        },
      ];
      await page.getByRole("button", { name: "Refresh fixes" }).click();
      await page
        .getByRole("button", { name: "Retry fix", exact: true })
        .waitFor();
      await audit("finding-failed");
      await page
        .getByRole("button", { name: "Retry fix", exact: true })
        .click();
      await page.getByText("Queued", { exact: true }).waitFor();
      settings = repairSettingsSchema.parse({ enabled: false });
      attempts = [];
      await context.close();
    }
  for (const [name, hash] of [
    ["agent", `#agent/${agent.id}`],
    ["finding", `#finding/${finding.id}`],
  ]) {
    const value = await promisify(execFile)(
      "bun",
      [
        "run",
        "--silent",
        "lint:ui",
        "--ready",
        name === "agent" ? ".agent-fix-summary" : ".repair-panel",
        "--json",
      ],
      {
        env: { ...process.env, LUX_UI_URL: app.origin + "/" + hash },
        timeout: 60000,
        maxBuffer: 2_000_000,
      },
    );
    await writeFile(`artifacts/repair/lintapple-${name}.json`, value.stdout);
  }
} finally {
  await writeFile(`${output}/report.json`, JSON.stringify(reports, null, 2));
  await browser.close();
  await app.close();
  await rm(directory, { recursive: true, force: true });
}
console.log(`Passed ${reports.length} repair UI states.`);
