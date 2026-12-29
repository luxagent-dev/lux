// Failure cases: the switcher hides a workspace, creating one strands the user
// outside it, invitations are created without a shareable link, a screen says
// Lux emailed someone when it did not, the join page
// lets the wrong account in or hides who invited them, switching workspaces
// loses the page, or a screen fails the UI policy at phone or desktop width.
// Browser uses the built app and real PostgreSQL handlers. Only Clerk identity
// is supplied by this fixture; no provider calls or customer resources are used.
import "./clerk-accounts.ts";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { Pool } from "pg";
import { chromium, type Page } from "playwright";
import { migrate } from "../scripts/migrate.ts";
import { createLux } from "./local-server.ts";
import { hostedAPI, failure } from "../src/hosted-api.ts";
import { sessionRequest } from "../src/customer-requests.ts";
import { checkPage, insideOpenMenu } from "./ui-audit.ts";

assert(process.env.DATABASE_URL?.includes("/lux_test_"));
const pool = new Pool({ connectionString: process.env.DATABASE_URL });
await migrate(pool);
// Dark states have an email provider. Light states use links only.
const emails: { to: string[]; text: string }[] = [];
let refuse = "";
const provider = createServer((request, response) => {
  let body = "";
  request.on("data", (chunk) => (body += chunk));
  request.on("end", () => {
    const message = JSON.parse(body) as (typeof emails)[0];
    const refused = message.to[0] === refuse;
    if (!refused) emails.push(message);
    response.writeHead(refused ? 422 : 200).end("{}");
  });
});
await new Promise<void>((resolve) => provider.listen(0, "127.0.0.1", resolve));
const output = "test-results/enterprise/workspace-browser";
await mkdir(output, { recursive: true });
const app = await createLux({
  directory: `${output}/local`,
  worker: false,
  port: 0,
});
Object.assign(process.env, {
  APP_ORIGIN: app.origin,
  LUX_RUNTIME: "local",
  LUX_EMAIL_FROM: "Lux <invites@lux.test>",
  EMAIL_API_URL: `http://127.0.0.1:${(provider.address() as { port: number }).port}`,
  LUX_CSRF_SECRET: randomBytes(32).toString("hex"),
  LUX_ENCRYPTION_KEY: randomBytes(32).toString("base64"),
  S3_BUCKET: "lux-test",
  AWS_REGION: "us-east-1",
  CRON_SECRET: "offline",
});
const run = randomUUID().replaceAll("-", "").slice(0, 8);
const person = (name: string) => ({
  userId: `user_${name}_${run}`,
  email: `${name}-${run}@example.test`,
});
const owner = person("owner");
const outsider = person("outsider");
const policy = JSON.parse(await readFile("ui-policy.json", "utf8"));
const browser = await chromium.launch();
const reports: unknown[] = [];

async function open(
  identity: { userId: string; email: string },
  width: number,
  colorScheme: "light" | "dark",
) {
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
  const actor = `clerk:${identity.userId}`;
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
        hostedAPI(buffered, actor, undefined, store, identity),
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
  return { context, page };
}

// Closed states audit the full page. For an open menu, assert every finding
// inside it; inactive background controls are checked in the closed states.
async function audit(page: Page, label: string, wholePage = true) {
  const report = await checkPage(page, policy);
  const screenshot = `${output}/${label}.png`;
  await page.screenshot({ path: screenshot });
  await writeFile(`${output}/${label}.json`, JSON.stringify(report, null, 2));
  const findings = wholePage
    ? report.findings
    : await insideOpenMenu(page, report.findings);
  reports.push({
    label,
    screenshot,
    scope: wholePage ? "page" : "menu",
    findings: report.findings,
    checkedFindings: findings,
  });
  assert.deepEqual(findings, [], label);
}

const switcher = (page: Page) =>
  page.locator(
    page.viewportSize()!.width <= 900
      ? ".mobile-topbar .workspace-switcher"
      : ".lux-sidebar .workspace-switcher",
  );
const openWorkspaces = async (page: Page) => {
  await switcher(page).click();
  await page
    .getByRole("menuitem", { name: "Switch workspace", exact: true })
    .click();
};

try {
  for (const width of [1440, 390])
    for (const colorScheme of ["light", "dark"] as const) {
      const state = `${width}-${colorScheme}`;
      const name = `Northwind ${width} ${colorScheme}`;
      // A new person each time: one address gets at most 3 emails a day.
      const teammate = person(`teammate_${width}_${colorScheme}`);
      const emailed = colorScheme === "dark";
      if (emailed) process.env.RESEND_API_KEY = "email-test-key";
      else delete process.env.RESEND_API_KEY;

      // The owner creates a company workspace from the switcher.
      const owned = await open(owner, width, colorScheme);
      const page = owned.page;
      await page.route(
        "**/api/workspaces",
        (route) =>
          route.fulfill({
            status: 503,
            json: { error: "Workspaces unavailable." },
          }),
        { times: 1 },
      );
      await page.goto(`${app.origin}/#runs`);
      await page.getByRole("heading", { name: "Runs", exact: true }).waitFor();
      await switcher(page).waitFor();
      await switcher(page).click();
      await page.getByText("Workspaces unavailable.").waitFor();
      await page.getByRole("menuitem", { name: "Try again" }).press("Enter");
      await page
        .getByRole("menuitem", { name: "Switch workspace", exact: true })
        .waitFor();
      await page.locator('[role="menu"]:focus-within').waitFor();
      await page.keyboard.press("Escape");
      await page.getByRole("menu").first().waitFor({ state: "detached" });
      await audit(page, `${state}-personal`);
      await openWorkspaces(page);
      await page
        .getByRole("menuitem", { name: "Create company workspace" })
        .waitFor();
      await audit(page, `${state}-switcher`, false);
      await page
        .getByRole("menuitem", { name: "Create company workspace" })
        .click();
      await page
        .getByRole("heading", { name: "Create a company workspace" })
        .waitFor();
      await page.getByLabel("Name", { exact: true }).fill(name);
      await audit(page, `${state}-create`);
      const created = page.waitForNavigation({ waitUntil: "domcontentloaded" });
      await page.getByRole("button", { name: "Continue", exact: true }).click();
      await created;
      assert.equal(new URL(page.url()).hash, "#new-workspace/invite");
      await page
        .getByRole("heading", { name: `Invite people to ${name}` })
        .waitFor();
      await page
        .getByLabel("Email 1", { exact: true })
        .fill(teammate.email.toUpperCase());
      await audit(page, `${state}-invite`);
      const invitation = page.waitForResponse(
        (response) =>
          response.url().endsWith("/api/workspace/invitations") &&
          response.request().method() === "POST",
      );
      await page
        .getByRole("button", {
          name: emailed ? "Send invitation" : "Create invitation link",
          exact: true,
        })
        .click();
      let { inviteUrl } = (await (await invitation).json()) as {
        inviteUrl: string;
      };
      await page
        .getByRole("heading", {
          name: emailed ? "Invitation sent" : "Share invitation links",
        })
        .waitFor();
      if (emailed) {
        // Join from the email itself, not from the response.
        const email = emails.at(-1)!;
        assert.deepEqual(email.to, [teammate.email]);
        assert(email.text.includes(inviteUrl));
        inviteUrl = email.text.match(/https?:\/\/\S+/)![0];
      }
      await page
        .getByRole("button", { name: `Copy link for ${teammate.email}` })
        .waitFor();
      await audit(page, `${state}-links`);
      await page.getByRole("button", { name: `Open ${name}` }).click();
      await page
        .getByRole("heading", { name: "Findings", exact: true })
        .waitFor();
      assert.equal(await switcher(page).innerText(), name);

      // Pending invitations show the role and who sent them.
      for (const section of ["general", "members"]) {
        let reads = 0;
        await page.route(
          "**/api/workspace",
          (route) =>
            route.fulfill({
              status: 503,
              json: {
                error:
                  ++reads === 1
                    ? "Temporarily unavailable."
                    : "Name unavailable.",
              },
            }),
          { times: section === "general" ? 2 : 1 },
        );
        let finish: (() => void) | undefined;
        const held = new Promise<void>((resolve) => {
          finish = resolve;
        });
        let attempts = 0;
        if (section === "general") {
          await page.route("**/api/tests", async (route) => {
            attempts++;
            if (attempts === 2) await held;
            if (attempts <= 2)
              await route.fulfill({
                status: 503,
                json: {
                  error:
                    attempts === 1
                      ? "Tests unavailable."
                      : "Still unavailable.",
                },
              });
            else await route.fallback();
          });
        }
        await page.goto(`${app.origin}/#workspace/${section}`);
        await page.getByText("Temporarily unavailable.").waitFor();
        if (section === "general") {
          const dialog = page.locator("#workspace-dialog");
          await dialog.getByText("Tests unavailable.").waitFor();
          assert.equal(
            await dialog.getByText("No customer test records.").count(),
            0,
          );
          assert.equal(
            await dialog.getByText("Loading usage limits…").count(),
            0,
          );
          const retry = dialog.getByRole("button", { name: "Try again" });
          await retry.focus();
          const sent = page.waitForRequest("**/api/tests");
          await page.keyboard.press("Enter");
          await sent;
          assert.equal(await retry.getAttribute("aria-busy"), "true");
          await page.keyboard.press("Enter");
          assert(
            await retry.evaluate((button) => button === document.activeElement),
          );
          finish!();
          await dialog.getByText("Still unavailable.").waitFor();
          assert(
            await retry.evaluate((button) => button === document.activeElement),
          );
          await page.keyboard.press("Enter");
          await dialog.getByText("No customer test records.").waitFor();
          await page.keyboard.press("Tab");
          await dialog
            .locator("input:enabled:focus, button:enabled:focus")
            .waitFor();
          assert.equal(attempts, 3);
          await page.unroute("**/api/tests");
        }
        const retryName = page.getByRole("button", { name: "Try again" });
        await retryName.focus();
        await page.keyboard.press("Enter");
        if (section === "general") {
          await page.getByText("Name unavailable.").waitFor();
          assert(
            await retryName.evaluate(
              (button) => button === document.activeElement,
            ),
          );
          await page.keyboard.press("Enter");
          await page.locator(".workspace-rename input:enabled").waitFor();
        }
      }
      await page
        .getByRole("heading", { name: "Members", exact: true })
        .waitFor();
      const pending = page
        .getByRole("list", { name: "Pending invitations" })
        .getByRole("listitem");
      await pending.filter({ hasText: teammate.email }).waitFor();
      assert.match(
        await pending.innerText(),
        new RegExp(`Invited by ${owner.email}`),
      );
      assert.match(await pending.innerText(), /Operator/);
      if (width === 390) {
        for (const control of [
          page
            .getByRole("navigation", { name: "Workspace settings" })
            .getByRole("link", { name: "Members", exact: true }),
          page.getByRole("button", { name: "Invite people", exact: true }),
          pending.getByRole("button", {
            name: `Actions for ${teammate.email}`,
          }),
        ]) {
          const box = await control.boundingBox();
          assert(box && box.width >= 44 && box.height >= 44);
        }
      }
      await audit(page, `${state}-members`);

      // If only some emails go out, name the people who still need a link.
      if (emailed) {
        refuse = `refused-${width}-${run}@example.test`;
        await page.getByRole("button", { name: "Invite people" }).click();
        await page
          .getByLabel("Email 1", { exact: true })
          .fill(`sent-${width}-${run}@example.test`);
        // Removing a row by keyboard goes on to the button that adds one. A
        // second Enter must not close the window or lose the addresses.
        await page.getByRole("button", { name: "Add another" }).click();
        await page.getByRole("button", { name: "Remove email 2" }).focus();
        await page.keyboard.press("Enter");
        const rows = page.locator("#invite-dialog .invite-row");
        assert.equal(await rows.count(), 1);
        assert.equal(
          await page.evaluate(() => document.activeElement?.textContent),
          "Add another",
        );
        await page.keyboard.press("Enter");
        assert.equal(await rows.count(), 2);
        assert.equal(
          await page.getByLabel("Email 1", { exact: true }).inputValue(),
          `sent-${width}-${run}@example.test`,
        );
        await page.getByRole("button", { name: "Remove email 2" }).click();
        await page.getByRole("button", { name: "Add another" }).click();
        await page.getByLabel("Email 2", { exact: true }).fill(refuse);
        await page.getByRole("button", { name: "Send 2 invitations" }).click();
        await page
          .getByRole("heading", { name: "Share invitation links" })
          .waitFor();
        const unsent = page
          .getByRole("list", { name: "Invitation links" })
          .getByRole("listitem")
          .filter({ hasText: "Not emailed" });
        assert.equal(await unsent.count(), 1);
        assert.match(await unsent.innerText(), new RegExp(refuse));
        await page.screenshot({ path: `${output}/${state}-partial.png` });
        await page.getByRole("button", { name: "Done", exact: true }).click();
        for (const email of [refuse, `sent-${width}-${run}@example.test`]) {
          await page
            .getByRole("button", { name: `Actions for ${email}` })
            .click();
          await page
            .getByRole("menuitem", { name: "Cancel invitation" })
            .click();
          await pending
            .filter({ hasText: email })
            .waitFor({ state: "detached" });
        }
      }

      // Someone signed in with another email sees why they can't join.
      if (state === "1440-light") {
        const other = await open(outsider, width, colorScheme);
        await other.page.goto(inviteUrl);
        await other.page
          .getByText(`This invitation is for ${teammate.email}.`)
          .waitFor();
        assert.equal(
          await other.page
            .getByRole("button", { name: `Join ${name}` })
            .count(),
          0,
        );
        await other.context.close();
      }

      // The teammate joins from the link and lands in the workspace.
      const joined = await open(teammate, width, colorScheme);
      await joined.page.goto(inviteUrl);
      await joined.page
        .getByRole("heading", { name: `Join ${name}` })
        .waitFor();
      await joined.page
        .getByText(`${owner.email} invited you as an operator.`)
        .waitFor();
      await audit(joined.page, `${state}-join`);
      const entered = joined.page.waitForNavigation({
        waitUntil: "domcontentloaded",
      });
      await joined.page.getByRole("button", { name: `Join ${name}` }).click();
      await entered;
      await joined.page
        .getByRole("heading", { name: "Findings", exact: true })
        .waitFor();
      await joined.page.waitForFunction(
        (label) =>
          [...document.querySelectorAll(".workspace-switcher")].some(
            (node) => (node as HTMLElement).innerText.trim() === label,
          ),
        name,
      );

      // Switching workspaces keeps the page.
      await joined.page.goto(`${app.origin}/#runs`);
      await joined.page
        .getByRole("heading", { name: "Runs", exact: true })
        .waitFor();
      await openWorkspaces(joined.page);
      const switched = joined.page.waitForNavigation({
        waitUntil: "domcontentloaded",
      });
      await joined.page
        .getByRole("menuitemradio", { name: /^Personal/ })
        .click();
      await switched;
      assert.equal(new URL(joined.page.url()).hash, "#runs");
      await joined.page.waitForFunction(() =>
        [...document.querySelectorAll(".workspace-switcher")].some(
          (node) => (node as HTMLElement).innerText.trim() === "Personal",
        ),
      );
      await joined.context.close();

      // The owner sees the new member with the invited role.
      await page.reload();
      const members = page.getByRole("list", { name: "Members" });
      await members.getByText(teammate.email).waitFor();
      assert.equal(
        await page.getByRole("list", { name: "Pending invitations" }).count(),
        0,
      );
      await owned.context.close();
    }
  await writeFile(
    `${output}/receipt.json`,
    JSON.stringify(
      {
        identity:
          "Fixture Clerk identities; built app, real workspace handlers and PostgreSQL",
        reports,
      },
      null,
      2,
    ),
  );
} finally {
  await browser.close();
  await app.close();
  provider.close();
  await pool.end();
  const { database } = await import("../src/postgres.ts");
  await database().end();
}
