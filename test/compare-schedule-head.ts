import { saveElementPicture } from "./element-picture.ts";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium, type Page } from "playwright";
import { createLux } from "./local-server.ts";
import { openManualAgentEditor } from "./agent-actions.ts";
import { checkPage } from "./ui-audit.ts";

// A person schedules an agent with the simple controls: weekdays at 9:30 AM
// New York time. Lux saves one cron schedule in that time zone, shows it in
// words, and reopens it in the same controls. A schedule the simple controls
// cannot show opens as Custom and survives an unrelated save unchanged.
const directory = await mkdtemp(join(tmpdir(), "lux-schedule-browser-"));
const output = "test-results/pair-schedule-head";
await mkdir(output, { recursive: true });
process.env.OPENAI_API_KEY = "offline-test-not-real";
const app = await createLux({ directory, port: 0, worker: false });
const browser = await chromium.launch();
const policy = JSON.parse(await readFile("ui-policy.json", "utf8"));
const receipt: Record<string, unknown> = { origin: "local createLux" };
const frequency = (page: Page) =>
  page.getByRole("group", { name: "How often" });
const pressed = async (page: Page, group: string) =>
  page
    .getByRole("group", { name: group, exact: true })
    .locator('button[aria-pressed="true"]')
    .allTextContents();

async function openSettings(page: Page, id: string) {
  // A fresh load reads the saved agent, not a still-open dialog.
  await page.goto("about:blank");
  await page.goto(`${app.origin}/#agent/${id}`);
  await page
    .getByRole("button", { name: "Edit agent settings", exact: true })
    .click();
  await page.locator("#editor").waitFor();
  const more = page.getByRole("button", { name: "More options", exact: true });
  if ((await more.getAttribute("aria-expanded")) !== "true") await more.click();
}

try {
  const page = await browser.newPage({
    viewport: { width: 1280, height: 900 },
    reducedMotion: "reduce",
  });
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.goto(`${app.origin}/#agents`);
  await openManualAgentEditor(page);
  await page.getByRole("button", { name: "More options", exact: true }).click();
  await page.getByLabel("Application URL").fill("https://example.test");
  await page.getByLabel("Agent name").fill("Weekday checkout");
  await page
    .locator("#editor")
    .getByLabel("What should Lux test?")
    .fill("Check that saved addresses survive reload.");
  await page.getByLabel("Projected cost limit (USD)").fill("1");

  // Off by default; Weekly starts on weekdays at 9:00 AM.
  assert.deepEqual(await pressed(page, "How often"), ["Off"]);
  await frequency(page).getByRole("button", { name: "Weekly" }).click();
  assert.deepEqual(await pressed(page, "Days"), [
    "Mon",
    "Tue",
    "Wed",
    "Thu",
    "Fri",
  ]);
  await page.getByLabel("Time", { exact: true }).fill("09:30");
  await page.locator("#f-scheduleTimeZone").selectOption("America/New_York");
  const summary = page.locator(".schedule-summary");
  await summary.getByText("Every weekday at 9:30 AM New York time").waitFor();
  assert.match(
    (await summary.textContent()) ?? "",
    /Up to 23 runs a month, or \$23\.00 at \$1\.00 per run\. Next run \w{3}, \w{3} \d+, 9:30 AM\./,
  );
  receipt.summary = await summary.textContent();

  // Removing a day updates the summary; the last day cannot be removed.
  await page.getByRole("button", { name: "Fri", exact: true }).click();
  await summary
    .getByText("Every Monday, Tuesday, Wednesday, and Thursday at 9:30 AM", {
      exact: false,
    })
    .waitFor();
  await page.getByRole("button", { name: "Fri", exact: true }).click();
  await summary
    .getByText("Every weekday at 9:30 AM", { exact: false })
    .waitFor();

  await saveElementPicture(
    page.locator("#editor"),
    `${output}/schedule-desktop-dark.png`,
  );
  const desktopAudit = await checkPage(page, policy);

  await page.locator("#save-editor").click();
  const confirm = page.getByRole("alertdialog");
  await confirm.waitFor();
  receipt.confirmation = await confirm.textContent();
  assert.match(
    receipt.confirmation as string,
    /Run every weekday at 9:30 AM New York time, up to 23 times a month\./,
  );
  await page
    .getByRole("button", { name: "Schedule agent", exact: true })
    .click();
  await page.locator("#editor").waitFor({ state: "hidden" });

  const saved = app.store.list("agent")[0]!;
  receipt.saved = {
    cronExpression: saved.cronExpression,
    scheduleTimeZone: saved.scheduleTimeZone,
    intervalMinutes: saved.intervalMinutes,
    maxRunsPerMonth: saved.scheduleWindow.maxRunsPerMonth,
    nextRunAt: saved.nextRunAt,
  };
  assert.equal(saved.cronExpression, "30 9 * * 1,2,3,4,5");
  assert.equal(saved.scheduleTimeZone, "America/New_York");
  assert.equal(saved.intervalMinutes, 0);
  assert.equal(saved.scheduleWindow.maxRunsPerMonth, 23);
  assert.equal(saved.maxScheduledMinutes, undefined);
  assert(saved.nextRunAt, "A saved schedule has a next run.");
  // The next run is 9:30 on a weekday in New York.
  const next = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/New_York",
    weekday: "short",
    hour: "numeric",
    minute: "2-digit",
  }).format(new Date(saved.nextRunAt));
  assert.match(next, /^(Mon|Tue|Wed|Thu|Fri) 9:30 AM$/);

  // The agent page says it in words, and settings reopen in the same controls.
  await page.goto(`${app.origin}/#agent/${saved.id}`);
  await page
    .getByText(/Every weekday at 9:30 AM New York time/)
    .first()
    .waitFor();
  await openSettings(page, saved.id);
  assert.deepEqual(await pressed(page, "How often"), ["Weekly"]);
  assert.equal(
    await page.getByLabel("Time", { exact: true }).inputValue(),
    "09:30",
  );

  // Mobile, light and dark.
  for (const colorScheme of ["light", "dark"] as const) {
    const phone = await browser.newPage({
      viewport: { width: 390, height: 844 },
      colorScheme,
      reducedMotion: "reduce",
      hasTouch: true,
      isMobile: true,
    });
    await phone.goto(`${app.origin}/#agents`);
    await openSettings(phone, saved.id);
    await phone.locator(".schedule-frequency").scrollIntoViewIfNeeded();
    await phone.screenshot({
      path: `${output}/schedule-mobile-${colorScheme}.png`,
    });
    receipt[`mobileAudit-${colorScheme}`] = (
      await checkPage(phone, policy)
    ).findings;
    await phone.close();
  }

  // A schedule the simple controls cannot show opens as Custom and is kept.
  app.store.update("agent", saved.id, {
    cronExpression: "*/15 9-17 * * 1-5",
    scheduleWindow: { ...saved.scheduleWindow, maxRunsPerMonth: 200 },
  });
  await openSettings(page, saved.id);
  assert.deepEqual(await pressed(page, "How often"), ["Custom"]);
  assert.equal(
    await page.locator("#f-cronExpression").inputValue(),
    "*/15 9-17 * * 1-5",
  );
  await page.getByLabel("Agent name").fill("Business hours checkout");
  await page.locator("#save-editor").click();
  await page.locator("#editor").waitFor({ state: "hidden" });
  const kept = app.store.get("agent", saved.id);
  assert.equal(kept.name, "Business hours checkout");
  assert.equal(kept.cronExpression, "*/15 9-17 * * 1-5");
  assert.equal(kept.scheduleWindow.maxRunsPerMonth, 200);

  // Schedule end dates preserve their exact instant across reopen/save in non-UTC timezones.
  // The end date must stay in the future. December keeps Pacific time at UTC-8.
  const endYear = new Date().getUTCFullYear() + 1;
  const pacific = await browser.newContext({
    viewport: { width: 1280, height: 900 },
    reducedMotion: "reduce",
    timezoneId: "America/Los_Angeles",
  });
  try {
    const pacificPage = await pacific.newPage();
    pacificPage.on("pageerror", (error) => errors.push(error.message));
    await openSettings(pacificPage, saved.id);
    await frequency(pacificPage).getByRole("button", { name: "Daily" }).click();
    await pacificPage
      .getByRole("button", { name: "End date and limits" })
      .click();
    await pacificPage
      .getByLabel("End date and time")
      .fill(`${endYear}-12-20T14:00`);
    await pacificPage.locator("#save-editor").click();
    await pacificPage
      .getByRole("button", { name: "Schedule agent", exact: true })
      .click();
    await pacificPage.locator("#editor").waitFor({ state: "hidden" });
    const firstSavedEnd = app.store.get("agent", saved.id).scheduleEndAt;
    assert.equal(firstSavedEnd, `${endYear}-12-20T22:00:00.000Z`);

    await openSettings(pacificPage, saved.id);
    await pacificPage
      .getByRole("button", { name: "End date and limits" })
      .click();
    assert.equal(
      await pacificPage.getByLabel("End date and time").inputValue(),
      `${endYear}-12-20T14:00`,
    );
    await pacificPage.getByLabel("Agent name").fill("Pacific schedule check");
    await pacificPage.locator("#save-editor").click();
    await pacificPage.locator("#editor").waitFor({ state: "hidden" });
    assert.equal(
      app.store.get("agent", saved.id).scheduleEndAt,
      `${endYear}-12-20T22:00:00.000Z`,
    );
  } finally {
    await pacific.close();
  }

  // Turning the schedule off saves a manual agent.
  await openSettings(page, saved.id);
  await frequency(page).getByRole("button", { name: "Off" }).click();
  await page.locator("#save-editor").click();
  await page.locator("#editor").waitFor({ state: "hidden" });
  const off = app.store.get("agent", saved.id);
  assert.equal(off.cronExpression, undefined);
  assert.equal(off.intervalMinutes, 0);

  assert.deepEqual(errors, []);
  receipt.desktopAudit = desktopAudit.findings;
  for (const key of ["desktopAudit", "mobileAudit-light", "mobileAudit-dark"])
    assert.deepEqual(receipt[key], [], `${key} has UI findings.`);
  receipt.result = "passed";
} finally {
  await writeFile(
    `${output}/receipt.json`,
    `${JSON.stringify(receipt, null, 2)}\n`,
  );
  await browser.close();
  await app.close();
  await rm(directory, { recursive: true, force: true });
}
