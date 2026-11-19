import assert from "node:assert/strict";
import { execFileSync, execFile } from "node:child_process";
import { realpathSync } from "node:fs";
import { promisify } from "node:util";
import { dirname, resolve } from "node:path";
import { mkdtemp, rm, writeFile, mkdir, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium } from "playwright";
import { createLux } from "./local-server.ts";
import { agentSchema, projectSchema } from "../src/domain.ts";

const directory = await mkdtemp(join(tmpdir(), "lux-payment-ui-"));
const app = await createLux({ directory, port: 0, worker: false });
const lintBin = execFileSync(
  "npm",
  ["exec", "--yes", "--package=lintapple@0.1.17", "--", "which", "lintapple"],
  { encoding: "utf8" },
).trim();
const { checkPage } = await import(
  resolve(dirname(realpathSync(lintBin)), "../src/index.js")
);
const { expectUI } = await import(
  resolve(dirname(realpathSync(lintBin)), "../src/playwright.js")
);
const policy = JSON.parse(await readFile("ui-policy.json", "utf8"));
const output = "test-results/prepaid-usage/ui";
await mkdir(output, { recursive: true });
const browser = await chromium.launch(
  process.platform === "darwin" ? { channel: "chrome" } : {},
);
try {
  const project = app.store.insert(
    "project",
    projectSchema.parse({
      name: "Payment check",
      origin: "https://example.com",
    }),
  );
  const agent = app.store.insert(
    "agent",
    agentSchema.parse({ mode: "first", projectId: project.id }),
  );
  const page = await browser.newPage({
    viewport: { width: 1280, height: 900 },
  });
  const methods: string[] = [];
  await page.route("**/api/state*", async (route) => {
    const response = await route.fetch();
    await route.fulfill({
      json: {
        ...(await response.json()),
        hosted: true,
        prepaid: true,
        keyPresent: true,
        ready: true,
      },
    });
  });
  await page.route("**/api/agents/*/preflight", async (route) => {
    const body = route.request().postDataJSON();
    methods.push(body.paymentMethod);
    await route.fulfill({
      json: {
        ready: true,
        agent,
        checks: [{ label: "OpenAI access", status: "pass", detail: "Ready" }],
        reservation: { minutes: 1450, actions: 1000, maxCostCents: 100 },
      },
    });
  });
  let starts = 0;
  let selected = "";
  await page.route("**/api/agents/*/runs", async (route) => {
    starts++;
    selected = route.request().postDataJSON().paymentMethod;
    await route.fulfill({
      status: 409,
      json: { error: "End of payment UI check." },
    });
  });
  await page.goto(`${app.origin}/#agent/${agent.id}`);
  await page.getByRole("button", { name: "Run now", exact: true }).click();
  await page.locator("#confirm-start").waitFor();
  assert.equal(
    starts,
    0,
    "Opening the start dialog must not charge either account.",
  );
  assert.equal(methods.at(-1), "prepaid");
  const choice = page.getByText(
    "Lux credits pay for model and compute use, plus 30%.",
    { exact: true },
  );
  await page
    .getByText("Lux credits pay for model and compute use, plus 30%.", {
      exact: true,
    })
    .waitFor();
  assert.equal(
    await page
      .getByRole("option", { name: "Use my own OpenAI key", exact: true })
      .count(),
    0,
  );
  await page.waitForFunction(
    () =>
      !document.querySelector<HTMLButtonElement>("#confirm-start")?.disabled,
  );
  assert.equal(methods.at(-1), "prepaid");
  assert.equal(starts, 0);
  await page.screenshot({ path: "/tmp/lux-payment-choice-desktop.png" });
  await page.setViewportSize({ width: 390, height: 844 });
  assert(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= innerWidth,
    ),
  );
  assert(await choice.isVisible());
  await page.screenshot({ path: "/tmp/lux-payment-choice-mobile.png" });
  await page.locator("#confirm-start").click();
  await page.getByText("End of payment UI check.", { exact: true }).waitFor();
  assert.equal(starts, 1);
  assert.equal(selected, "prepaid");
  await writeFile(
    "/tmp/lux-payment-choice-browser.json",
    JSON.stringify(
      {
        passed: true,
        preflightMethods: methods,
        startMethod: selected,
        starts,
        desktopWidth: 1280,
        mobileWidth: 390,
      },
      null,
      2,
    ),
  );
  const run = await app.runner.startRun(agent.id);
  app.store.update("run", run.id, { state: "completed" });
  await page.route(`**/api/runs/${run.id}`, async (route) => {
    const response = await route.fetch();
    await route.fulfill({
      json: {
        ...(await response.json()),
        cost: {
          currency: "USD",
          status: "estimated",
          model: { estimatedMicros: 1300, payer: "customer" },
          worker: {
            estimatedMicros: 670,
            payer: "customer",
            chargedMinutes: 1,
          },
          totalEstimatedMicros: 1970,
          markupPercent: 30,
          tokens: { input: 100, cachedInput: 0, output: 100 },
          modelUsage: [],
          workerAttempts: [],
          unknown: [],
          meteringUnknown: false,
          budgetMicros: 100000,
        },
      },
    });
  });
  await page.route("**/api/account/billing", (route) =>
    route.fulfill({
      json: {
        enabled: true,
        cardPresent: true,
        availableUsdMicros: 9410000,
        purchases: [],
      },
    }),
  );
  await page.route("**/api/account/billing/checkout", (route) =>
    route.fulfill({
      status: 409,
      json: { error: "Payment test ended before Checkout." },
    }),
  );
  const audits: { name: string; findings: unknown[] }[] = [];
  const audit = async (name: string) => {
    const dialog = page.getByRole("dialog");
    await (
      (await dialog.count())
        ? dialog.getByRole("heading").first()
        : page.getByRole("heading", { level: 1 }).first()
    ).click();
    await page.mouse.move(0, 0);
    await page.waitForFunction(async () => {
      await document.fonts.ready;
      await new Promise<void>((done) =>
        requestAnimationFrame(() => requestAnimationFrame(() => done())),
      );
      return document
        .getAnimations()
        .filter((a) => a.effect?.getTiming().iterations !== Infinity)
        .every((a) => a.playState === "finished");
    });
    const report = await checkPage(page, policy);
    await writeFile(`${output}/${name}.json`, JSON.stringify(report, null, 2));
    await page.screenshot({ path: `${output}/${name}.png`, fullPage: true });
    await expectUI(
      page,
      {
        attach: async (_name: string, data: { body: string }) =>
          writeFile(`${output}/${name}-attachment.json`, data.body),
      },
      policy,
    );
    audits.push({ name, findings: report.findings });
  };
  for (const width of [390, 1440])
    for (const theme of ["light", "dark"] as const) {
      await page.setViewportSize({ width, height: 1000 });
      await page.emulateMedia({ colorScheme: theme });
      await page.goto(
        `${app.origin}/?ui-check=${width}-${theme}#agent/${agent.id}`,
      );
      await page.getByRole("button", { name: "Run now", exact: true }).click();
      await page.locator("#confirm-start").waitFor();
      await audit(`${width}-${theme}-preflight`);
      await page.locator("#confirm-start").click();
      await page
        .getByText("End of payment UI check.", { exact: true })
        .waitFor();
      await audit(`${width}-${theme}-start-error`);
      await page.goto(`${app.origin}/?billing=setup`);
      await page.getByRole("button", { name: "Pay $5", exact: true }).waitFor();
      await audit(`${width}-${theme}-billing`);
      await page.getByRole("button", { name: "Pay $5", exact: true }).click();
      await page
        .getByText("Payment test ended before Checkout.", { exact: true })
        .waitFor();
      await audit(`${width}-${theme}-payment-error`);
      await page
        .getByRole("button", { name: "Close Billing and credits", exact: true })
        .click();
      await page.getByRole("dialog").waitFor({ state: "hidden" });
      await page.goto(`${app.origin}/#run/${run.id}`);
      await page.getByText("Worker, paid by you:", { exact: false }).waitFor();
      await audit(`${width}-${theme}-run-cost`);
    }
  await writeFile(`${output}/report.json`, JSON.stringify(audits, null, 2));
  const cli = await promisify(execFile)(
    "npm",
    ["run", "--silent", "lint:ui", "--", "--json"],
    {
      env: { ...process.env, LUX_UI_URL: app.origin },
      timeout: 60000,
      maxBuffer: 2e6,
    },
  );
  await writeFile(`${output}/lintapple-cli.json`, cli.stdout);
  console.log(`Payment browser check passed: ${audits.length} UI states.`);
} finally {
  await browser.close();
  await app.close();
  await rm(directory, { recursive: true, force: true });
}
