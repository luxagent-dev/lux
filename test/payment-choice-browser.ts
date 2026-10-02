import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium } from "playwright";
import { createLux } from "./local-server.ts";
import { agentSchema, projectSchema } from "../src/domain.ts";

const directory = await mkdtemp(join(tmpdir(), "lux-payment-ui-"));
const app = await createLux({ directory, port: 0, worker: false });
const browser = await chromium.launch();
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
    agentSchema.parse({ projectId: project.id }),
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
  const choice = page.getByRole("combobox", { name: "Payment method" });
  await choice.click();
  await page
    .getByRole("option", { name: "Use my own OpenAI key", exact: true })
    .click();
  await page
    .getByText("OpenAI bills your account directly.", { exact: false })
    .waitFor();
  await page.waitForFunction(
    () =>
      !document.querySelector<HTMLButtonElement>("#confirm-start")?.disabled,
  );
  assert.equal(methods.at(-1), "customer_key");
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
  assert.equal(selected, "customer_key");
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
  console.log("Payment choice browser check passed.");
} finally {
  await browser.close();
  await app.close();
  await rm(directory, { recursive: true, force: true });
}
