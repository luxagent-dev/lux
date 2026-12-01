import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium } from "playwright";
import { agentSchema, projectSchema } from "../src/domain.ts";
import { createLux } from "./local-server.ts";
import { checkPage } from "./ui-audit.ts";

const output =
  process.env.LUX_CONNECTIONS_ARTIFACTS || "test-results/connections";
const before = process.argv.includes("--capture-before");
await mkdir(output, { recursive: true });
const directory = await mkdtemp(join(tmpdir(), "lux-connections-"));
const app = await createLux({ directory, worker: false, port: 0 });
const browser = await chromium.launch(
  process.platform === "darwin" ? { channel: "chrome" } : {},
);
const project = app.store.insert(
  "project",
  projectSchema.parse({
    name: "Northstar storefront",
    origin: "https://storefront.example.test",
  }),
);
const agents = ["Checkout and saved addresses", "Account recovery"].map(
  (name) =>
    app.store.insert(
      "agent",
      agentSchema.parse({
        projectId: project.id,
        name,
        task: "Check the storefront for reproducible failures.",
        maxCostCents: 100,
      }),
    ),
);
const policy = JSON.parse(await readFile("ui-policy.json", "utf8"));
const reports: unknown[] = [];
const saves: unknown[] = [];
try {
  for (const width of [390, 1440])
    for (const theme of ["dark", "light"] as const) {
      const page = await browser.newPage({
        viewport: { width, height: width === 390 ? 844 : 900 },
        deviceScaleFactor: 2,
        colorScheme: theme,
        isMobile: width === 390,
        hasTouch: width === 390,
        reducedMotion: "reduce",
      });
      const rules: Record<string, unknown>[] = [];
      await page.route("**/api/state*", async (route) => {
        const response = await route.fetch();
        await route.fulfill({
          json: { ...(await response.json()), hosted: true },
        });
      });
      await page.route("**/api/account/webhooks", (route) =>
        route.fulfill({
          json: [
            {
              kind: "slack",
              configured: true,
              workspaceName: "Northstar engineering",
              channelName: "#lux-testing",
              lastDeliveryStatus: "delivered",
              oauthManaged: true,
            },
            {
              kind: "discord",
              configured: true,
              workspaceName: "Server 624080684541149184",
              channelName: "Channel 1549095175475961927",
              lastDeliveryStatus: "delivered",
              oauthManaged: true,
            },
          ],
        }),
      );
      await page.route("**/api/integrations/linear", (route) =>
        route.fulfill({
          json: { connected: true, workspace: "northstar-engineering" },
        }),
      );
      await page.route("**/api/deployments/github", (route) =>
        route.fulfill({
          json: {
            configured: true,
            installations: [{ installation_id: 1, account_login: "northstar" }],
            rules,
          },
        }),
      );
      await page.route("**/api/deployments/github/repositories?*", (route) =>
        route.fulfill({
          json: {
            repositories: [
              { id: 1, full_name: "northstar/storefront" },
              { id: 2, full_name: "northstar/platform" },
            ],
            hasMore: false,
          },
        }),
      );
      await page.route("**/api/deployments/github/rules", async (route) => {
        const body = route.request().postDataJSON();
        saves.push(body);
        rules.push({
          id: "synthetic-rule",
          installation_id: body.installationId,
          repository_id: body.repositoryId,
          repository_name: body.repositoryName,
          agent_id: body.agentId,
          environment: "production",
          enabled: body.enabled,
          max_runs_per_day: body.maxRunsPerDay,
        });
        await route.fulfill({ json: rules[0] });
      });
      await page.goto(`${app.origin}/#agents`);
      await page
        .getByRole("heading", { name: "Agents", exact: true })
        .waitFor();
      await page.evaluate((theme) => {
        document.documentElement.dataset.mode = theme;
      }, theme);
      if (width === 390) {
        await page
          .getByRole("navigation", { name: "Mobile navigation" })
          .getByRole("button", { name: "Settings", exact: true })
          .tap();
        await page
          .getByRole("dialog", { name: "Settings", exact: true })
          .getByRole("button", { name: "Connections", exact: true })
          .tap();
      } else {
        await page
          .getByRole("button", { name: "Settings", exact: true })
          .click();
        await page
          .getByRole("menuitem", { name: "Connections", exact: true })
          .click();
      }
      const dialog = page.locator("#connections-dialog");
      await page
        .getByText("Northstar engineering · #lux-testing", { exact: false })
        .waitFor();
      await page
        .getByRole("combobox", { name: "Repository", exact: true })
        .waitFor({ state: "attached" });
      await page.screenshot({
        path: `${output}/${width}-${theme}-overview.png`,
      });
      const deployment = dialog.locator(".chat-destination").nth(3);
      await deployment.evaluate((section) => {
        const body = section.closest(".dialog-body")!;
        body.scrollTop +=
          section.getBoundingClientRect().top -
          body.getBoundingClientRect().top -
          24;
      });
      await page.screenshot({
        path: `${output}/${width}-${theme}-deployment.png`,
      });
      if (before) {
        await page.close();
        continue;
      }
      const agent = page.getByRole("combobox", { name: "Agent", exact: true });
      assert.match(await agent.innerText(), /Choose an agent/);
      const enable = page.getByRole("button", {
        name: "Enable production runs",
        exact: true,
      });
      assert(await enable.isDisabled());
      reports.push({
        width,
        theme,
        state: "unselected",
        ...(await checkPage(page, policy)),
      });
      await agent.click();
      await page
        .getByRole("option", { name: agents[0]!.name, exact: true })
        .click();
      const limit = page.getByRole("combobox", {
        name: "Maximum runs per 24 hours",
        exact: true,
      });
      await limit.click();
      await page.getByRole("option", { name: "3 runs", exact: true }).click();
      const access = page.getByRole("button", {
        name: "Manage northstar access",
        exact: true,
      });
      await access.focus();
      await page.keyboard.press("Enter");
      await page
        .getByRole("button", { name: "Disconnect northstar", exact: true })
        .waitFor();
      assert.equal(
        saves.length,
        reports.length - 1,
        "Managing access must not submit a deployment rule.",
      );
      assert.match(await agent.innerText(), /Checkout and saved addresses/);
      assert.match(await limit.innerText(), /3 runs/);
      await access.click();
      await enable.click();
      await page
        .getByText("On · Up to 3 runs per 24 hours", { exact: false })
        .waitFor();
      assert.deepEqual(saves.at(-1), {
        installationId: 1,
        repositoryId: 1,
        repositoryName: "northstar/storefront",
        agentId: agents[0]!.id,
        enabled: true,
        maxRunsPerDay: 3,
      });
      await page.screenshot({ path: `${output}/${width}-${theme}-saved.png` });
      await page.close();
    }
  await writeFile(
    `${output}/report.json`,
    JSON.stringify({ reports, saves, synthetic: true }, null, 2),
  );
  assert(
    reports.every(
      (report) => (report as { findings: unknown[] }).findings.length === 0,
    ),
    "Inspect the Connections Lintapple report.",
  );
} finally {
  await browser.close();
  await app.close();
  await rm(directory, { recursive: true, force: true });
}
