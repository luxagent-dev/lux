// Failures: an invalid deadline, snoozing a closed/duplicate finding, cross-account
// changes, lost queue/evidence state, early/duplicate reminders, alerts escaping a
// snooze, stale deadlines after resnoozing, and a lost draft after a failed save.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { chromium } from "playwright";
import { findingFeatureFixture } from "./finding-feature-fixture.ts";
import { checkPage } from "./ui-audit.ts";
import {
  reviewBoxlessControlContrast,
  reviewUnmeasuredContrast,
} from "./ui-contrast.ts";
import {
  queueReportedFinding,
  deliverPendingWebhooks,
} from "../src/outgoing-webhook.ts";
import { database as webhookDatabase } from "../src/postgres.ts";
import policy from "../ui-policy.json" with { type: "json" };

const app = await findingFeatureFixture(),
  browser = await chromium.launch();
const output = "test-results/finding-snooze";
await mkdir(output, { recursive: true });
const checks: string[] = [];
const finding = app.findings[0]!;
const request = (
  method: string,
  path: string,
  data?: unknown,
  token = "write",
) =>
  fetch(app.origin + "/api/v1" + path, {
    method,
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${token}`,
    },
    body: data === undefined ? undefined : JSON.stringify(data),
  });
const update = (until: string | null, token = "write") =>
  request(
    "PUT",
    `/findings/${finding.id}/queue`,
    { snoozedUntil: until },
    token,
  );
try {
  const until = new Date(Date.now() + 3600_000).toISOString();
  assert.equal((await update(until, "read")).status, 403);
  assert.equal((await update(until, "other")).status, 404);
  for (const invalid of [
    "invalid",
    new Date(Date.now() - 60_000).toISOString(),
    new Date(Date.now() + 367 * 86400_000).toISOString(),
  ])
    assert.equal((await update(invalid)).status, 400);
  assert.equal((await update(until)).status, 200);
  assert.equal((await update(until)).status, 200);
  const saved = await app.store.get("finding", finding.id);
  assert.equal(saved.snoozedUntil, until);
  assert.equal(saved.queueState, finding.queueState);
  assert.deepEqual(saved.evidenceIds, finding.evidenceIds);
  const active = await request("POST", "/findings/search", {});
  assert.equal((await active.json()).total, 1);
  const snoozed = await request("POST", "/findings/search", {
    snooze: "snoozed",
  });
  assert.equal((await snoozed.json()).items[0].id, finding.id);
  const reminders = await app.pool.query(
    "SELECT * FROM lux_finding_notifications WHERE owner=$1 AND finding_id=$2 AND kind='snooze_due'",
    [app.owner, finding.id],
  );
  assert.equal(reminders.rowCount, 1);
  assert.equal(
    (await (await request("GET", "/findings/notifications")).json()).length,
    0,
  );
  const webhookId = randomUUID();
  await app.pool.query(
    "INSERT INTO lux_webhooks(id,owner,kind,target_box) VALUES($1,$2,'automation','synthetic-never-sent')",
    [webhookId, app.owner],
  );
  await queueReportedFinding(app.store, saved);
  assert.equal(
    (
      await app.pool.query(
        "SELECT count(*)::int AS n FROM lux_webhook_deliveries WHERE owner=$1",
        [app.owner],
      )
    ).rows[0].n,
    0,
  );
  await update(null);
  await queueReportedFinding(
    app.store,
    await app.store.get("finding", finding.id),
  );
  assert.equal(
    (
      await app.pool.query(
        "SELECT count(*)::int AS n FROM lux_webhook_deliveries WHERE owner=$1",
        [app.owner],
      )
    ).rows[0].n,
    1,
  );
  await update(until);
  assert.equal(
    (
      await app.pool.query(
        "SELECT next_attempt_at>now() AS deferred FROM lux_webhook_deliveries WHERE owner=$1",
        [app.owner],
      )
    ).rows[0].deferred,
    true,
  );
  process.env.DATABASE_URL = app.databaseUrl;
  await app.pool.query(
    "UPDATE lux_webhook_deliveries SET next_attempt_at=now() WHERE owner=$1",
    [app.owner],
  );
  assert.equal(
    await deliverPendingWebhooks(1, Date.now() + 10000, async () => {
      throw new Error("A snoozed finding escaped to an external destination");
    }),
    0,
  );
  assert.equal(
    (
      await app.pool.query(
        "SELECT attempts FROM lux_webhook_deliveries WHERE owner=$1",
        [app.owner],
      )
    ).rows[0].attempts,
    0,
  );
  await update(null);
  assert.equal(
    (
      await app.pool.query(
        "SELECT count(*)::int AS n FROM lux_finding_notifications WHERE owner=$1 AND kind='snooze_due'",
        [app.owner],
      )
    ).rows[0].n,
    0,
  );
  const duplicate = await app.store.insert("finding", {
    runId: finding.runId,
    projectId: finding.projectId,
    title: "Repeated checkout failure",
    severity: finding.severity,
    surface: finding.surface,
    expected: finding.expected,
    actual: finding.actual,
    basis: finding.basis,
    steps: finding.steps,
    evidenceIds: finding.evidenceIds,
    fingerprint: "duplicate-fixture",
    status: "duplicate",
    duplicateOf: finding.id,
  });
  assert.equal(
    (
      await request("PUT", `/findings/${duplicate.id}/queue`, {
        snoozedUntil: until,
      })
    ).status,
    409,
  );
  await update(until);
  const later = new Date(Date.now() + 7200_000).toISOString();
  await update(later);
  const rescheduled = await app.pool.query(
    "SELECT created_at FROM lux_finding_notifications WHERE owner=$1 AND finding_id=$2 AND kind='snooze_due'",
    [app.owner, finding.id],
  );
  assert.equal(rescheduled.rowCount, 1);
  assert.equal(new Date(rescheduled.rows[0].created_at).toISOString(), later);
  await request("PUT", `/findings/${finding.id}/queue`, {
    state: "invalid",
    reason: "Not supported",
  });
  assert.equal(
    (await app.store.get("finding", finding.id)).snoozedUntil,
    undefined,
  );
  assert.equal(
    (
      await app.pool.query(
        "SELECT count(*)::int AS n FROM lux_finding_notifications WHERE owner=$1 AND finding_id=$2 AND kind='snooze_due'",
        [app.owner, finding.id],
      )
    ).rows[0].n,
    0,
  );
  assert.equal((await update(until)).status, 409);
  await request("PUT", `/findings/${finding.id}/queue`, {
    state: "triage",
    reason: "Supported checkout flow",
  });
  checks.push(
    "REST: deadline bounds, authorization, idempotent reminders, preserved evidence/workflow, active/snoozed filtering, alert suppression/defer, closed finding rejection.",
  );
  for (const width of [1440, 390])
    for (const theme of ["dark", "light"] as const) {
      const page = await browser.newPage({
        viewport: { width, height: 960 },
        colorScheme: theme,
        reducedMotion: "reduce",
        hasTouch: width === 390,
      });
      await page.addInitScript(
        (mode) =>
          window.addEventListener("DOMContentLoaded", () => {
            document.documentElement.dataset.mode = mode;
            document.documentElement.style.colorScheme = mode;
          }),
        theme,
      );
      const errors: string[] = [];
      page.on("pageerror", (e) => errors.push(e.message));
      const audit = async (state: string) => {
        const report = await checkPage(page, policy);
        const controls = await reviewBoxlessControlContrast(
            page,
            report.findings,
          ),
          measured = new Set(controls.map((p) => p.selector));
        const contrastProof = [
          ...controls,
          ...(await reviewUnmeasuredContrast(
            page,
            report.findings.filter((f) => !measured.has(f.selector)),
          )),
        ];
        for (const item of contrastProof) measured.add(item.selector);
        await writeFile(
          `${output}/${width}-${theme}-${state}.json`,
          JSON.stringify({ ...report, contrastProof }, null, 2),
        );
        assert.deepEqual(
          report.findings.filter((f) => !measured.has(f.selector)),
          [],
          state,
        );
        await page.screenshot({
          path: `${output}/${width}-${theme}-${state}.png`,
          fullPage: true,
        });
      };
      await page.goto(app.origin + "/#findings");
      await page.locator(`[data-finding-id="${finding.id}"]`).hover();
      await page
        .locator(`[data-finding-id="${finding.id}"]`)
        .getByRole("button", { name: `Manage ${finding.title}`, exact: true })
        .click();
      await page.getByLabel("Snooze", { exact: true }).click();
      await page
        .getByRole("option", { name: "Tomorrow at 9:00", exact: true })
        .click();
      await audit("choose-deadline");
      app.failNext(`/${finding.id}/queue`);
      await page
        .getByRole("button", { name: "Save changes", exact: true })
        .click();
      await page.getByText(/0 updated.*1 could not/).waitFor();
      await audit("save-error");
      await page
        .getByRole("button", { name: "Retry failed", exact: true })
        .click();
      await page.getByRole("dialog").waitFor({ state: "hidden" });
      // The old list stays on screen until the debounced search returns.
      await Promise.all([
        page.waitForResponse((r) => r.url().endsWith("/api/findings/search")),
        page.getByRole("button", { name: "Snoozed", exact: true }).click(),
      ]);
      await page.locator(".inbox-loading").waitFor({ state: "hidden" });
      await page.locator(`[data-finding-id="${finding.id}"]`).waitFor();
      await audit("snoozed");
      await page.reload();
      await page.locator(`[data-finding-id="${finding.id}"]`).hover();
      await page
        .locator(`[data-finding-id="${finding.id}"]`)
        .getByRole("button", { name: `Manage ${finding.title}`, exact: true })
        .click();
      await page.getByLabel("Snooze", { exact: true }).click();
      await page
        .getByRole("option", { name: "Not snoozed", exact: true })
        .click();
      await page
        .getByRole("button", { name: "Save changes", exact: true })
        .click();
      await page.getByRole("dialog").waitFor({ state: "hidden" });
      await page.getByText("No snoozed findings.", { exact: true }).waitFor();
      await audit("empty");
      await page.getByRole("button", { name: "Open", exact: true }).click();
      await page.locator(`[data-finding-id="${finding.id}"]`).waitFor();
      await page.goto(app.origin + `/#finding/${finding.id}`);
      await page
        .getByRole("button", { name: "More finding actions", exact: true })
        .click();
      await page
        .getByRole("button", { name: "Snooze finding", exact: true })
        .click();
      await page.getByLabel("Snooze", { exact: true }).click();
      await page
        .getByRole("option", { name: "Choose date and time", exact: true })
        .click();
      await page
        .getByLabel("Snooze until", { exact: true })
        .fill("2030-01-01T09:00");
      await page
        .getByRole("button", { name: "Save snooze", exact: true })
        .click();
      await page.getByRole("dialog").getByRole("alert").waitFor();
      await page.keyboard.press("Escape");
      assert.equal(
        await page
          .getByRole("button", { name: "More finding actions", exact: true })
          .evaluate((e) => e === document.activeElement),
        true,
      );
      assert.deepEqual(errors, []);
      checks.push(
        `${width}px ${theme}: choose deadline, save failure/retry, reload, unsnooze, empty list, report action, invalid date and keyboard recovery.`,
      );
      await page.close();
    }
  const soon = new Date(Date.now() + 1200).toISOString();
  await update(soon);
  await new Promise((resolve) => setTimeout(resolve, 1300));
  assert.equal(
    (await (await request("POST", "/findings/search", {})).json()).total,
    2,
  );
  const due = await (await request("GET", "/findings/notifications")).json();
  assert.equal(
    due.filter((n: { kind: string }) => n.kind === "snooze_due").length,
    1,
  );
  await update(null);
  await writeFile(
    `${output}/receipt.json`,
    JSON.stringify(
      {
        passed: true,
        command:
          "node --import ./test/offline-openai.ts test/finding-snooze-browser.ts",
        source:
          "Browser and REST -> production handlers -> PostgreSQL. Synthetic findings; no paid providers or outbound deliveries.",
        checks,
      },
      null,
      2,
    ),
  );
} finally {
  await browser.close();
  await app.close();
  await webhookDatabase().end();
}
