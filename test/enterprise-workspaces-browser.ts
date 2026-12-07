import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { Pool } from "pg";
import { chromium } from "playwright";
import { migrate } from "../scripts/migrate.ts";
import { createLux } from "./local-server.ts";
import { hostedAPI, failure } from "../src/hosted-api.ts";
import { sessionRequest } from "../src/customer-requests.ts";
import { checkPage } from "./ui-audit.ts";

// Browser uses the built app and real PostgreSQL handlers. Only Clerk identity
// is supplied by this fixture; no provider calls or customer resources are used.
assert(process.env.DATABASE_URL?.includes("/lux_test_"));
const pool = new Pool({ connectionString: process.env.DATABASE_URL });
await migrate(pool);
const output = "test-results/enterprise/workspace-browser";
await mkdir(output, { recursive: true });
const app = await createLux({
  directory: `${output}/local`,
  worker: false,
  port: 0,
});
Object.assign(process.env, {
  APP_ORIGIN: app.origin,
  LUX_CSRF_SECRET: randomBytes(32).toString("hex"),
  LUX_ENCRYPTION_KEY: randomBytes(32).toString("base64"),
  S3_BUCKET: "lux-test",
  AWS_REGION: "us-east-1",
  CRON_SECRET: "offline",
});
const userId = `user_browser_${randomUUID().replaceAll("-", "")}`;
const actor = `clerk:${userId}`;
const browser = await chromium.launch();
const reports: unknown[] = [];
try {
  for (const width of [1440, 390])
    for (const colorScheme of ["light", "dark"] as const) {
      const context = await browser.newContext({
        viewport: { width, height: width === 390 ? 844 : 960 },
        colorScheme,
        reducedMotion: "reduce",
        hasTouch: width === 390,
      });
      const page = await context.newPage();
      page.on("pageerror", (error) =>
        console.error("Browser error", error.message),
      );
      await page.route("**/api/**", async (route) => {
        const incoming = route.request();
        const request = new Request(incoming.url(), {
          method: incoming.method(),
          headers: await incoming.allHeaders(),
          body: incoming.postData() || undefined,
        });
        let response: Response;
        try {
          response = await sessionRequest(request, actor, (buffered, store) =>
            hostedAPI(buffered, actor, undefined, store, {
              userId,
              email: "owner@example.test",
            }),
          );
        } catch (error) {
          response = failure(error);
        }
        await route.fulfill({
          status: response.status,
          headers: Object.fromEntries(response.headers),
          body: await response.text(),
        });
      });
      const open = async () => {
        const settings =
          width === 390
            ? page
                .getByRole("navigation", { name: "Mobile navigation" })
                .getByRole("button", { name: "Settings", exact: true })
            : page.getByRole("button", { name: "Settings", exact: true });
        await settings.click();
        await page
          .getByRole(width === 390 ? "button" : "menuitem", {
            name: "Workspace",
            exact: true,
          })
          .click();
        await page
          .getByRole("combobox", { name: "Current workspace", exact: true })
          .waitFor();
      };
      await page.goto(app.origin);
      await open();
      await page
        .getByLabel("New company workspace", { exact: true })
        .fill(`Acme ${width} ${colorScheme}`);
      const navigation = page.waitForNavigation({
        waitUntil: "domcontentloaded",
      });
      await page
        .getByRole("button", { name: "Create workspace", exact: true })
        .click();
      await navigation;
      await page.waitForFunction(() =>
        document.cookie.includes("lux_workspace=workspace:"),
      );
      await page.screenshot({ path: `${output}/selected-debug.png` });
      await open();
      await page.getByLabel("Workspace name", { exact: true }).waitFor();
      assert.equal(
        await page.getByLabel("Workspace name", { exact: true }).inputValue(),
        `Acme ${width} ${colorScheme}`,
      );
      await page
        .getByLabel("Invite member", { exact: true })
        .fill("engineer@example.test");
      await page
        .getByRole("button", { name: "Create invitation", exact: true })
        .click();
      await page.getByLabel("Invitation link", { exact: true }).waitFor();
      await page.waitForFunction(() =>
        [...document.querySelectorAll("button")].some(
          (button) =>
            button.textContent?.trim() === "Create invitation" &&
            !button.disabled,
        ),
      );
      const screenshot = `${output}/${width}-${colorScheme}.png`;
      await page.screenshot({ path: screenshot });
      const report = await checkPage(
        page,
        JSON.parse(await readFile("ui-policy.json", "utf8")),
      );
      await writeFile(
        `${output}/${width}-${colorScheme}.json`,
        JSON.stringify(report, null, 2),
      );
      reports.push({
        width,
        colorScheme,
        screenshot,
        findings: report.findings,
      });
      assert.deepEqual(report.findings, []);
      await context.close();
    }
  await writeFile(
    `${output}/receipt.json`,
    JSON.stringify(
      {
        identity:
          "Fixture Clerk identity; real workspace handlers and PostgreSQL",
        reports,
      },
      null,
      2,
    ),
  );
} finally {
  await browser.close();
  await app.close();
  await pool.end();
  const { database } = await import("../src/postgres.ts");
  await database().end();
}
