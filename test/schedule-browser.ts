import { projectSchema } from "../src/domain.ts";
import { saveElementPicture } from "./element-picture.ts";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium, type Locator, type Page } from "playwright";
import { modelProvider } from "../src/models.ts";
import { createLux } from "./local-server.ts";
import {
  closeAgentSetting,
  nameAgent,
  openAgentSetting,
  openManualAgentEditor,
} from "./agent-actions.ts";
import { checkPage, insideOpenMenu } from "./ui-audit.ts";
import { reviewUnmeasuredContrast } from "./ui-contrast.ts";
import { releaseCases } from "../scripts/test-cases.mjs";

// A person schedules an agent with the simple controls: weekdays at 9:30 AM
// New York time. Lux saves one cron schedule in that time zone, shows it in
// words, and reopens it in the same controls. A schedule the simple controls
// cannot show opens as Custom and survives an unrelated save unchanged.
const directory = await mkdtemp(join(tmpdir(), "lux-schedule-browser-"));
const output = "test-results/schedule-browser";
await mkdir(output, { recursive: true });
process.env.OPENAI_API_KEY = "offline-test-not-real";
const app = await createLux({ directory, port: 0, worker: false });
const browser = await chromium.launch(
  process.platform === "darwin" ? { channel: "chrome" } : {},
);
const policy = JSON.parse(await readFile("ui-policy.json", "utf8"));
const receipt: Record<string, unknown> = { origin: "local createLux" };
const frequency = (page: Page) =>
  page.getByRole("group", { name: "How often" });
const pressed = async (page: Page, group: string) =>
  page
    .getByRole("group", { name: group, exact: true })
    .locator('button[aria-pressed="true"]')
    .allTextContents();

// The panel covers part of the window, so its text is measured on its own.
async function panelFindings(page: Page) {
  const findings = await insideOpenMenu(
    page,
    (await checkPage(page, policy)).findings,
  );
  const measured = new Set(
    (await reviewUnmeasuredContrast(page, findings)).map(
      ({ selector }) => selector,
    ),
  );
  return findings.filter(({ selector }) => !measured.has(selector));
}

async function openSettings(page: Page, id: string) {
  // A fresh load reads the saved agent, not a still-open dialog.
  await page.goto("about:blank");
  await page.goto(`${app.origin}/#agent/${id}`);
  await page
    .getByRole("button", { name: "Edit agent settings", exact: true })
    .click();
  await page.locator("#editor").waitFor();
  await openAgentSetting(page, "Schedule");
}

async function checkKeySpacing(action: Locator, width: number) {
  const gap = await action.evaluate((button) => {
    const text = button.previousElementSibling!.getBoundingClientRect();
    const rect = button.getBoundingClientRect();
    return { rows: rect.top - text.bottom, columns: rect.left - text.right };
  });
  if (width === 390) assert.equal(Math.round(gap.rows), 12);
  else assert(gap.rows < 0 && gap.columns >= 12);
}

// A member can edit a schedule without permission to manage the workspace's keys.
async function scheduleHelp(id: string, width: number, member: boolean) {
  const page = await browser.newPage({
    viewport: { width, height: width === 390 ? 844 : 960 },
    reducedMotion: "reduce",
  });
  try {
    let saved: boolean | undefined;
    let updatedAt: string | null = null;
    app.store.update("agent", id, {
      lastScheduleSkipReason: "Scheduled runs need your own AI key.",
      skippedScheduledRuns: 1,
    });
    await page.route("**/api/state*", async (route) => {
      const response = await route.fetch();
      const state = await response.json();
      const agent = state.agents.find((item: { id: string }) => item.id === id);
      const billingKeys =
        saved === undefined
          ? []
          : [
              {
                id: "default",
                provider: modelProvider(agent?.model),
                configured: true,
                validated: saved,
                isDefault: true,
                name: "Default",
                updatedAt,
              },
            ];
      await route.fulfill({
        response,
        json: {
          ...state,
          hosted: true,
          keyPresent: false,
          billingKeys,
          ...(member
            ? { role: "member", permissions: ["read", "write", "run"] }
            : {}),
        },
      });
    });
    await page.route("**/api/account/provider-keys", (route) =>
      route.fulfill({ json: { keys: [] } }),
    );
    await page.goto(`${app.origin}/#agent/${id}`);
    await page
      .getByText(
        /The last run was skipped. Scheduled runs need your own AI key/,
      )
      .waitFor();
    const keys = page.getByRole("button", {
      name: "Add a key",
      exact: true,
    });
    assert.equal(await keys.count(), member ? 0 : 1);
    if (!member) {
      await checkKeySpacing(keys, width);
      await keys.click();
      await page.locator("#openai-form").waitFor();
      await page.keyboard.press("Escape");
      await page.locator("#openai-form").waitFor({ state: "hidden" });
    }
    await openSettings(page, id);
    const editor = page.getByRole("dialog", { name: "Schedule", exact: true });
    const open = editor.getByRole("button", {
      name: "Add a key",
      exact: true,
    });
    const warning = editor.getByText(
      member
        ? /Ask an admin to add an AI key/
        : /Scheduled runs need your own AI key/,
    );
    await warning.waitFor();
    assert.equal(await open.count(), member ? 0 : 1);
    if (!member) {
      await checkKeySpacing(open, width);
      const task = page.locator("#editor").getByLabel("What should Lux test?");
      await closeAgentSetting(page);
      await task.fill("Keep this edit");
      await openAgentSetting(page, "Schedule");
      await open.click();
      const dialog = page.getByRole("dialog", { name: "AI provider keys" });
      await dialog.locator("#openai-form").waitFor();
      await page.keyboard.press("Escape");
      await dialog.waitFor({ state: "hidden" });
      await warning.waitFor();
      assert.equal(await task.inputValue(), "Keep this edit");
    }
    await frequency(page).getByRole("button", { name: "Off" }).click();
    await warning.waitFor({ state: "hidden" });
    assert.equal(await open.count(), 0);

    app.store.update("agent", id, {
      lastScheduleSkipReason: "Your AI key was refused.",
    });
    saved = false;
    await page.goto(`${app.origin}/#agent/${id}`);
    await page.reload();
    await page
      .getByText("The last run was skipped. Your AI key was refused.")
      .waitFor();
    await openSettings(page, id);
    await editor
      .getByText("Your AI key was refused.", { exact: true })
      .waitFor();
    assert.equal(
      await editor.getByRole("button", { name: "Check your key" }).count(),
      member ? 0 : 1,
    );

    const { cronExpression, intervalMinutes } = app.store.get("agent", id);
    app.store.update("agent", id, {
      cronExpression: undefined,
      intervalMinutes: 0,
    });
    await page.reload();
    await page.getByRole("heading", { name: "When it runs" }).waitFor();
    assert.equal(await page.locator(".schedule-key").count(), 0);
    app.store.update("agent", id, { cronExpression, intervalMinutes });

    saved = true;
    await page.reload();
    await page
      .getByText("The last run was skipped. Your AI key was refused.")
      .waitFor();
    assert.equal(
      await page.getByRole("button", { name: "Check your key" }).count(),
      member ? 0 : 1,
    );

    updatedAt = new Date(
      Date.parse(app.store.get("agent", id).updatedAt!) + 1000,
    ).toISOString();
    await page.reload();
    await page.getByRole("heading", { name: "When it runs" }).waitFor();
    assert.equal(await page.locator(".schedule-key").count(), 0);
    saved = false;
    await page.reload();
    await page
      .getByText("The last run was skipped. Your AI key was refused.")
      .waitFor();

    saved = true;
    app.store.update("agent", id, { lastScheduleSkipReason: undefined });
    await page.reload();
    await page.getByRole("heading", { name: "When it runs" }).waitFor();
    assert.equal(await page.locator(".schedule-key").count(), 0);
    await openSettings(page, id);
    await frequency(page).waitFor();
    assert.equal(await editor.locator(".schedule-key").count(), 0);
  } finally {
    await page.close();
  }
}

try {
  const page = await browser.newPage({
    viewport: { width: 1280, height: 900 },
    reducedMotion: "reduce",
  });
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  app.store.insert(
    "project",
    projectSchema.parse({ origin: "https://example.test" }),
  );
  await page.goto(`${app.origin}/#agents`);
  await openManualAgentEditor(page);
  await nameAgent(page, "Weekday checkout");
  await page
    .locator("#editor")
    .getByLabel("What should Lux test?")
    .fill("Check that saved addresses survive reload.");
  await page.locator("#f-maxCostDollars").fill("1");
  const row = page
    .locator("#editor")
    .getByRole("button", { name: /^Schedule: / });
  assert.equal(await row.getAttribute("aria-label"), "Schedule: Off");
  await openAgentSetting(page, "Schedule");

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
    page.getByRole("dialog", { name: "Schedule", exact: true }),
    `${output}/schedule-desktop-dark.png`,
  );
  const desktopAudit = await panelFindings(page);

  await closeAgentSetting(page);
  assert.match(
    (await row.getAttribute("aria-label")) ?? "",
    /^Schedule: Every weekday at 9:30 AM/,
  );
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
    receipt[`mobileAudit-${colorScheme}`] = await panelFindings(phone);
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
  await closeAgentSetting(page);
  await nameAgent(page, "Business hours checkout");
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
    await closeAgentSetting(pacificPage);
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
    await closeAgentSetting(pacificPage);
    await nameAgent(pacificPage, "Pacific schedule check");
    await pacificPage.locator("#save-editor").click();
    await pacificPage.locator("#editor").waitFor({ state: "hidden" });
    assert.equal(
      app.store.get("agent", saved.id).scheduleEndAt,
      `${endYear}-12-20T22:00:00.000Z`,
    );
  } finally {
    await pacific.close();
  }

  for (const [width, member] of releaseCases([390, 1440], [false, true]))
    await scheduleHelp(saved.id, width, member);

  // Turning the schedule off saves a manual agent.
  await openSettings(page, saved.id);
  await frequency(page).getByRole("button", { name: "Off" }).click();
  await closeAgentSetting(page);
  await page.locator("#save-editor").click();
  await page.locator("#editor").waitFor({ state: "hidden" });
  const off = app.store.get("agent", saved.id);
  assert.equal(off.cronExpression, undefined);
  assert.equal(off.intervalMinutes, 0);

  assert.deepEqual(errors, []);
  receipt.desktopAudit = desktopAudit;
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
