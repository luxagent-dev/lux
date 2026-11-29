// Real Next route -> Clerk signature verification -> admin guard -> hosted API
// -> PostgreSQL quota -> local Axiom transport fixture. No paid calls.
import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import type { BrowserContext } from "playwright";
import { checkPage } from "./ui-audit.ts";

export async function verifyAdmin({
  origin,
  admin,
  customer,
  resetQuota,
  configured,
}: {
  origin: string;
  admin: () => Promise<BrowserContext>;
  customer: () => Promise<BrowserContext>;
  resetQuota: () => Promise<unknown>;
  configured: boolean;
}) {
  const output = "test-results/admin";
  await mkdir(output, { recursive: true });
  const policy = JSON.parse(await readFile("ui-policy.json", "utf8"));
  const response = await fetch(`${origin}/admin`, { redirect: "manual" });
  assert.equal(response.status, 307);
  assert.equal(
    new URL(response.headers.get("location")!, origin).pathname,
    "/sign-in",
  );
  assert.equal(
    new URL(response.headers.get("location")!, origin).searchParams.get(
      "redirect_url",
    ),
    "/admin",
  );
  const denied = await customer();
  const deniedPage = await denied.newPage();
  await deniedPage.goto(`${origin}/admin`);
  await deniedPage
    .getByRole("heading", { name: "Admin access required" })
    .waitFor();
  assert.equal(
    await deniedPage.getByRole("button", { name: "Search logs" }).count(),
    0,
  );
  assert.equal(
    (await denied.request.get(`${origin}/api/operator/logs`)).status(),
    403,
  );
  await denied.close();
  const receipts = [];
  for (const width of [1440, 390])
    for (const colorScheme of ["light", "dark"] as const) {
      await resetQuota();
      const context = await admin();
      const page = await context.newPage();
      await page.setViewportSize({ width, height: 960 });
      await page.emulateMedia({ colorScheme });
      await page.goto(`${origin}/admin`);
      await page.getByRole("heading", { name: "Logs", exact: true }).waitFor();
      if (!configured) {
        await page.getByText(/Log search needs an Axiom query token/).waitFor();
        assert.equal(
          await page
            .getByRole("button", { name: "Search logs", exact: true })
            .isDisabled(),
          true,
        );
        const report = await checkPage(page, policy);
        assert.deepEqual(report.findings, []);
        await writeFile(
          `${output}/${width}-${colorScheme}-unconfigured.json`,
          JSON.stringify(report, null, 2),
        );
        receipts.push({
          width,
          colorScheme,
          search: false,
          details: false,
          findings: report.findings.length,
        });
        await context.close();
        continue;
      }
      await page.getByLabel("Search text").fill("connection");
      await page
        .getByRole("button", { name: "Search logs", exact: true })
        .click();
      await page
        .getByText("Worker connection failed", { exact: true })
        .waitFor();
      await page
        .locator(".admin-event [aria-expanded]")
        .filter({ hasText: "Worker connection failed" })
        .focus();
      await page.keyboard.press("Enter");
      await page.getByText(/at connect \(worker.ts:42:1\)/).waitFor();
      await page.getByRole("button", { name: "Filters", exact: true }).click();
      await page
        .getByLabel("Run ID", { exact: true })
        .fill("11111111-1111-4111-8111-111111111111");
      await page.getByLabel("Time range").selectOption("custom");
      await page
        .getByLabel("Start time", { exact: true })
        .fill("2026-11-20T09:00");
      await page
        .getByLabel("End time", { exact: true })
        .fill("2026-11-20T10:00");
      const searched = page.waitForResponse((response) =>
        response.url().endsWith("/operator/logs/search"),
      );
      await page
        .getByRole("button", { name: "Search logs", exact: true })
        .click();
      const historical = await searched;
      assert.equal(historical.status(), 200);
      const query = historical.request().postDataJSON();
      assert.equal(query.runId, "11111111-1111-4111-8111-111111111111");
      assert.equal(Date.parse(query.end) - Date.parse(query.start), 3600000);
      assert.match(query.start, /^2026-11-20/);
      await page.locator(".admin-event [aria-expanded]").click();
      const report = await checkPage(page, policy);
      await writeFile(
        `${output}/${width}-${colorScheme}.json`,
        JSON.stringify(report, null, 2),
      );
      assert.deepEqual(report.findings, []);
      await page.screenshot({
        path: `${output}/${width}-${colorScheme}.png`,
        fullPage: true,
      });
      {
        for (const [text, expected] of [
          ["fixture-outage", "Lux is temporarily unavailable"],
          ["fixture-empty", "No logs found"],
          ["fixture-partial", "Results are incomplete"],
        ]) {
          await page.getByLabel("Search text").fill(text!);
          await page
            .getByRole("button", { name: "Search logs", exact: true })
            .click();
          await page.getByText(new RegExp(expected!)).waitFor();
          const stateReport = await checkPage(page, policy);
          await writeFile(
            `${output}/${width}-${colorScheme}-${text}.json`,
            JSON.stringify(stateReport, null, 2),
          );
          assert.deepEqual(stateReport.findings, []);
        }
        // Browser CSRF remains enforced even for a granted admin.
        assert.equal(
          (
            await context.request.post(`${origin}/api/operator/logs/search`, {
              data: {},
            })
          ).status(),
          403,
        );
      }
      receipts.push({
        width,
        colorScheme,
        search: true,
        details: true,
        findings: report.findings.length,
      });
      await context.close();
    }
  await writeFile(
    `${output}/${configured ? "receipt" : "unconfigured-receipt"}.json`,
    JSON.stringify(
      {
        passed: true,
        anonymous: "sign-in returns to /admin",
        customer: "denied",
        receipts,
      },
      null,
      2,
    ),
  );
}
