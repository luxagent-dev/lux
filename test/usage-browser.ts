import { checkPage } from "./ui-audit.ts";
import assert from "node:assert/strict";
import type { RequestListener } from "node:http";
import { execFile } from "node:child_process";
import { mkdtemp, mkdir, readFile, writeFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { promisify } from "node:util";
import { chromium } from "playwright";
import { createLux } from "./local-server.ts";
import { agentSchema, projectSchema } from "../src/domain.ts";
import type { AccountCost, State } from "../web/model.ts";
const directory = await mkdtemp(join(tmpdir(), "lux-usage-"));
const output = "artifacts/usage";
await mkdir(output, { recursive: true });
const app = await createLux({ directory, port: 0, worker: false });
const project = app.store.insert(
  "project",
  projectSchema.parse({ name: "Usage check", origin: "https://example.com" }),
);
const agent = app.store.insert(
  "agent",
  agentSchema.parse({ mode: "first", projectId: project.id }),
);
let starts = 0;
const state: State = await (await fetch(app.origin + "/api/state")).json();
state.hosted = true;
state.prepaid = true;
state.keyPresent = true;
const ledger = () => ({
  month: "2026-10",
  usedMinutes: 287,
  reservedMinutes: 0,
  remainingMinutes: 2713,
  monthlyMinutes: 3000,
  activeWorkers: 0,
  concurrentRuns: 2,
});
const estimate = (): AccountCost => ({
  currency: "USD",
  modelEstimatedMicros: 3060000,
  workerEstimatedMicros: 283500,
  monthly: {
    month: "2026-10",
    modelEstimatedMicros: 1650000,
    workerEstimatedMicros: 9000,
    sandboxEstimatedMicros: 0,
  },
  bySource: {
    month: "2026-10",
    sources: [
      {
        source: "api",
        runs: 21,
        modelEstimatedMicros: 1650000,
        workerEstimatedMicros: 0,
        sandboxEstimatedMicros: 0,
      },
      {
        source: "web",
        runs: 1,
        modelEstimatedMicros: 0,
        workerEstimatedMicros: 9000,
        sandboxEstimatedMicros: 0,
      },
    ],
  },
  alert: { thresholdCents: null, alertedMonth: null },
  unknownSessions: 43,
  unknownAttempts: 16,
  pendingSessions: 5,
  pendingAttempts: 0,
  reconciliations: [],
});
let costs = estimate(),
  failCosts = false,
  failSave = false;
const alerts: (number | null)[] = [];
let costsHold: Promise<void> | undefined, saveHold: Promise<void> | undefined;
const original = app.server.listeners("request")[0] as RequestListener;
app.server.removeAllListeners("request");
app.server.on("request", async (req, res) => {
  const path = new URL(req.url || "/", app.origin).pathname;
  const json = (data: unknown, status = 200) => {
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify(data));
  };
  if (path === "/api/state") return json(state);
  if (path === `/api/agents/${agent.id}/preflight`)
    return json({
      ready: false,
      checks: [
        {
          label: "Account allowance",
          status: "fail",
          detail: "Your monthly minutes are used.",
        },
      ],
      reservation: { minutes: 40, actions: 120 },
    });
  if (path === `/api/agents/${agent.id}/runs` && req.method === "POST") {
    starts++;
    return json({ error: "This run must remain blocked." }, 409);
  }

  if (path === "/api/account/costs") {
    if (costsHold) await costsHold;
    return failCosts
      ? json({ error: "Cost estimates are unavailable." }, 503)
      : json(costs);
  }
  if (path === "/api/account/cost-alert" && req.method === "PUT") {
    let text = "";
    for await (const chunk of req) text += chunk;
    const body = JSON.parse(text) as { thresholdCents: number | null };
    alerts.push(body.thresholdCents);
    if (saveHold) await saveHold;
    if (failSave) return json({ error: "Could not save the cost alert." }, 503);
    costs.alert.thresholdCents = body.thresholdCents;
    return json(costs.alert);
  }
  if (path === "/api/account/billing")
    return json({
      enabled: true,
      cardPresent: true,
      availableUsdMicros: 50000000,
      creditEnd: "2026-11-01",
      purchases: [],
    });
  if (path === "/api/reviews")
    return json({ configured: true, installations: [] });
  return original(req, res);
});
const policy = JSON.parse(await readFile("ui-policy.json", "utf8"));
const browser = await chromium.launch(
  process.platform === "darwin" ? { channel: "chrome" } : {},
);
const reports: unknown[] = [];
try {
  for (const width of [390, 1440])
    for (const theme of ["light", "dark"] as const) {
      state.usage = ledger();
      costs = estimate();
      failCosts = false;
      failSave = false;
      const context = await browser.newContext({
        viewport: { width, height: 1000 },
        colorScheme: theme,
      });
      const page = await context.newPage();
      const audit = async (name: string) => {
        const dialog = page.getByRole("dialog");
        if (name !== "settings-menu")
          await (
            (await dialog.count())
              ? dialog.getByRole("heading").first()
              : page.getByRole("heading", { level: 1 })
          ).click();
        await page.mouse.move(0, 0);
        await page.waitForFunction(async () => {
          await new Promise<void>((done) =>
            requestAnimationFrame(() => requestAnimationFrame(() => done())),
          );
          return document
            .getAnimations()
            .filter((a) => a.effect?.getTiming().iterations !== Infinity)
            .every((a) => a.playState === "finished");
        });
        const report = await checkPage(page, policy);
        reports.push({ width, theme, name, ...report });
        await writeFile(
          `${output}/${width}-${theme}-${name}.json`,
          JSON.stringify(report, null, 2),
        );
        await page.screenshot({
          path: `${output}/${width}-${theme}-${name}.png`,
          fullPage: true,
        });
        assert.deepEqual(
          report.findings,
          [],
          `${width} ${name}: ${JSON.stringify(report.findings)}`,
        );
      };
      state.usage = { ...ledger(), usedMinutes: 3000, remainingMinutes: 0 };
      await page.goto(app.origin + `/#agent/${agent.id}`);
      await page.getByRole("button", { name: "Run now", exact: true }).click();
      await page
        .getByRole("link", { name: "View usage and billing", exact: true })
        .waitFor();
      assert(await page.locator("#confirm-start").isDisabled());
      assert.equal(starts, 0);
      await audit("blocked-run");
      await page
        .getByRole("link", { name: "View usage and billing", exact: true })
        .click();
      await page
        .getByRole("heading", { name: "Usage and billing", exact: true })
        .waitFor();
      state.usage = ledger();
      await page.goto(app.origin + "/#reviews");
      await page
        .getByRole("heading", { name: "Connect a repository", exact: true })
        .waitFor();
      assert.equal(
        await page
          .getByRole("button", { name: "Usage and limits", exact: true })
          .count(),
        0,
      );
      assert.equal(
        await page.getByText("Monthly minutes", { exact: true }).count(),
        0,
      );
      let releaseCosts!: () => void;
      costsHold = new Promise<void>((done) => {
        releaseCosts = done;
      });
      if (width === 390) {
        await page
          .getByRole("button", { name: "Settings", exact: true })
          .click();
        await audit("settings-menu");
        await page
          .getByRole("button", { name: "Usage and billing", exact: true })
          .click();
      } else {
        await page
          .getByRole("button", { name: "Settings", exact: true })
          .click();
        await audit("settings-menu");
        await page
          .getByRole("menuitem", { name: "Usage and billing", exact: true })
          .click();
      }
      await page
        .getByRole("status")
        .filter({ hasText: "Loading cost estimates…" })
        .waitFor();
      await audit("loading");
      releaseCosts();
      costsHold = undefined;
      await page.locator("[data-usage-ready]").waitFor();
      assert.match(page.url(), /#usage$/);
      await page
        .getByRole("heading", { name: "Usage and billing", exact: true })
        .waitFor();
      assert.match(
        await page.locator(".usage-overview").innerText(),
        /287 \/ 3,000/,
      );
      assert.equal(
        await page.getByText("Reserved minutes", { exact: true }).count(),
        0,
      );
      assert(await page.getByText("$3.06", { exact: true }).isHidden());
      await audit("overview");
      await page.getByRole("button", { name: /^Cost estimates/ }).click();
      await page.getByLabel("Alert threshold (USD)").waitFor();
      assert.match(
        await page.locator(".cost-summary").innerText(),
        /October 2026/,
      );
      assert(await page.getByText("$3.06", { exact: true }).isHidden());
      const saveAlert = page.getByRole("button", {
        name: "Save alert",
        exact: true,
      });
      assert(await saveAlert.isDisabled());
      assert.equal(await page.locator(".usage-alert-form .hint").count(), 0);
      assert.equal(await page.locator(".usage-alert-state").innerText(), "Off");
      await audit("cost-estimates");
      await page
        .getByRole("button", { name: "Estimate breakdown", exact: true })
        .click();
      await page.getByText("Paid by Lux", { exact: true }).waitFor();
      await audit("estimate-breakdown");
      await page
        .getByRole("button", { name: "Recorded history", exact: true })
        .click();
      await page.getByText("$3.06", { exact: true }).waitFor();
      await audit("recorded-history");
      await page
        .getByRole("button", { name: "Recorded history", exact: true })
        .click();
      const threshold = page.getByLabel("Alert threshold (USD)");
      await threshold.fill("25");
      assert(await saveAlert.isEnabled());
      await threshold.fill("25.00");
      assert(await saveAlert.isEnabled());
      let releaseSave!: () => void;
      saveHold = new Promise<void>((done) => {
        releaseSave = done;
      });
      await page
        .getByRole("button", { name: "Save alert", exact: true })
        .click();
      assert(
        await page
          .getByRole("button", { name: "Saving…", exact: true })
          .isDisabled(),
      );
      await audit("saving-alert");
      releaseSave();
      saveHold = undefined;
      await page
        .getByRole("status")
        .filter({ hasText: "Cost alert saved." })
        .waitFor();
      assert.equal(alerts.at(-1), 2500);
      assert(await saveAlert.isDisabled());
      assert.equal(await page.locator(".usage-alert-state").innerText(), "On");
      await threshold.fill("25");
      assert(
        await saveAlert.isDisabled(),
        "Equivalent amounts must remain unchanged",
      );
      await audit("alert-saved");
      await page.reload();
      await page.locator("[data-usage-ready]").waitFor();
      await page.getByRole("button", { name: /^Cost estimates/ }).click();
      assert.equal(await threshold.inputValue(), "25.00");
      await threshold.fill("");
      const saved = page.waitForResponse((r) =>
        r.url().endsWith("/api/account/cost-alert"),
      );
      await page
        .getByRole("button", { name: "Save alert", exact: true })
        .click();
      await saved;
      await page
        .getByRole("button", { name: "Save alert", exact: true })
        .waitFor();
      assert.equal(alerts.at(-1), null);
      await page.waitForFunction(
        () =>
          document.querySelector(".usage-alert-state")?.textContent === "Off",
      );
      assert(await saveAlert.isDisabled());
      await threshold.fill("0");
      assert.equal(
        await threshold.evaluate((el: HTMLInputElement) => el.validity.valid),
        false,
      );
      const count = alerts.length;
      await page
        .getByRole("button", { name: "Save alert", exact: true })
        .click();
      assert.equal(alerts.length, count);
      failSave = true;
      await threshold.fill("26");
      await page
        .getByRole("button", { name: "Save alert", exact: true })
        .click();
      await page
        .getByRole("alert")
        .filter({ hasText: "Could not save the cost alert." })
        .waitFor();
      await audit("alert-error");
      failSave = false;
      await page
        .getByRole("button", { name: "How minutes are counted", exact: true })
        .click();
      await audit("minute-rules");
      await page
        .getByRole("button", { name: "Manage credits", exact: true })
        .click();
      await page
        .getByRole("heading", { name: "Past credits", exact: true })
        .waitFor();
      await page.getByText("Credit balance: $50.00", { exact: true }).waitFor();
      assert.equal(
        await page.getByRole("button", { name: /pay|add card/i }).count(),
        0,
      );
      await audit("billing-dialog");
      await page
        .getByRole("button", { name: "Close Past credits", exact: true })
        .click();
      await page.goto(app.origin + "/?billing=complete");
      await page
        .getByRole("heading", { name: "Past credits", exact: true })
        .waitFor();
      assert.match(page.url(), /#usage$/);
      await page
        .getByRole("button", { name: "Close Past credits", exact: true })
        .click();
      state.usage = {
        ...ledger(),
        reservedMinutes: 40,
        remainingMinutes: 2673,
        activeWorkers: 1,
      };
      await page.reload();
      await page.locator("[data-usage-ready]").waitFor();
      await page.getByText("40 minutes reserved", { exact: true }).waitFor();
      await audit("reserved-minutes");
      failCosts = true;
      await page.reload();
      await page
        .getByRole("alert")
        .filter({ hasText: "Cost estimates are unavailable." })
        .waitFor();
      await audit("load-error");
      failCosts = false;
      await page
        .getByRole("button", { name: "Retry estimates", exact: true })
        .click();
      await page.getByRole("button", { name: /^Cost estimates/ }).waitFor();
      costs = estimate();
      costs.bySource.sources = [];
      costs.monthly = {
        ...costs.monthly,
        modelEstimatedMicros: 0,
        workerEstimatedMicros: 0,
        sandboxEstimatedMicros: 0,
      };
      costs.unknownSessions = 0;
      costs.unknownAttempts = 0;
      costs.pendingSessions = 0;
      state.usage = { ...ledger(), usedMinutes: 0, remainingMinutes: 3000 };
      await page.reload();
      await page.locator("[data-usage-ready]").waitFor();
      await page.getByRole("button", { name: /^Cost estimates/ }).click();
      await page
        .getByText("No recorded runs this month.", { exact: true })
        .waitFor();
      assert(await page.getByText("Paid by Lux", { exact: true }).isHidden());
      assert(await saveAlert.isDisabled());
      await audit("empty-sources");
      await page
        .getByRole("button", { name: "Estimate breakdown", exact: true })
        .click();
      await page.getByText("Paid by Lux", { exact: true }).waitFor();
      await audit("empty-breakdown");
      await context.close();
    }
  costs = estimate();
  state.usage = ledger();
  const result = await promisify(execFile)(
    "bun",
    ["run", "--silent", "lint:ui", "--ready", "[data-usage-ready]", "--json"],
    {
      env: { ...process.env, LUX_UI_URL: app.origin + "/#usage" },
      timeout: 60000,
      maxBuffer: 2e6,
    },
  );
  await writeFile(`${output}/lintapple.json`, result.stdout);
} finally {
  await writeFile(`${output}/report.json`, JSON.stringify(reports, null, 2));
  await browser.close();
  await app.close();
  await rm(directory, { recursive: true, force: true });
}
console.log(`Passed ${reports.length} usage UI states.`);
