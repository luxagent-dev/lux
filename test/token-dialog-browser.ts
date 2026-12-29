import { saveElementPicture } from "./element-picture.ts";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium, type Locator } from "playwright";
import { createLux } from "./local-server.ts";
import { openSetting } from "./settings-page.ts";
import { checkPage } from "./ui-audit.ts";
import { reviewUnmeasuredContrast } from "./ui-contrast.ts";
import type { TokenRecord } from "../web/model.ts";

// Controlled token endpoints exercise the real dashboard without credentials,
// paid model calls, or a worker. Hosted auth/persistence stay in hosted-browser.
const directory = await mkdtemp(join(tmpdir(), "lux-token-dialog-"));
const app = await createLux({ directory, worker: false, port: 0 });
const browser = await chromium.launch(
  process.platform === "darwin" ? { channel: "chrome" } : {},
);
const output = "test-results/token-dialog";
await mkdir(output, { recursive: true });
await rm(`${output}/receipt.json`, { force: true });
const policy = JSON.parse(await readFile("ui-policy.json", "utf8"));
const receipts: unknown[] = [];
const now = new Date("2026-12-06T12:00:00Z");
const expires = (days: number) =>
  new Date(now.getTime() + days * 86400000).toISOString();
const seed: TokenRecord[] = [
  {
    id: "old",
    name: "Old CLI",
    scopes: ["read"],
    revoked_at: "2026-11-20T15:00:00Z",
    expires_at: expires(19),
  },
  {
    id: "cursor",
    name: "Cursor Mobile",
    scopes: ["read", "credentials", "run", "write", "cleanup"],
    revoked_at: null,
    expires_at: expires(22),
  },
  {
    id: "setup",
    name: "Agent setup",
    scopes: ["read", "write", "credentials"],
    revoked_at: null,
    expires_at: expires(-80),
  },
  {
    id: "ci",
    name: "GitHub Actions",
    scopes: ["run", "read", "write"],
    revoked_at: null,
    expires_at: expires(30),
  },
  {
    id: "discord",
    name: "Discord bot",
    scopes: ["read", "write", "run", "cleanup"],
    revoked_at: null,
    expires_at: expires(12),
  },
];
try {
  for (const width of [1440, 390])
    for (const theme of ["dark", "light"] as const) {
      const context = await browser.newContext({
        viewport: { width, height: width === 390 ? 672 : 900 },
        deviceScaleFactor: 2,
        colorScheme: theme,
        timezoneId: "UTC",
        hasTouch: width === 390,
        isMobile: width === 390,
        reducedMotion: "reduce",
        permissions: ["clipboard-read", "clipboard-write"],
      });
      let tokens = structuredClone(seed),
        posts = 0,
        deletes = 0;
      let failLoad = true,
        failCreate = true,
        failRevoke = true;
      let releaseCreate!: () => void;
      let pendingCreate = new Promise<void>((resolve) => {
        releaseCreate = resolve;
      });
      const secret = "lux_" + "1".repeat(43);
      await context.route("**/api/state*", async (route) => {
        const response = await route.fetch();
        await route.fulfill({
          response,
          json: { ...(await response.json()), hosted: true, operator: true },
        });
      });
      await context.route("**/api/tokens{,/**}", async (route) => {
        const method = route.request().method();
        if (method === "GET") {
          if (failLoad) {
            failLoad = false;
            return route.fulfill({
              status: 503,
              json: { error: "Could not load tokens." },
            });
          }
          return route.fulfill({ json: tokens });
        }
        if (method === "POST") {
          posts++;
          if (failCreate) {
            failCreate = false;
            return route.fulfill({
              status: 503,
              json: { error: "Token creation failed. Try again." },
            });
          }
          await pendingCreate;
          const data = route.request().postDataJSON();
          assert.deepEqual(data, {
            name: "Phone automation",
            expiresInDays: 7,
            scopes: ["read", "write", "run"],
          });
          const token = {
            id: "new",
            name: data.name,
            scopes: data.scopes,
            revoked_at: null,
            expires_at: expires(7),
          };
          tokens.unshift(token);
          return route.fulfill({ json: { ...token, token: secret } });
        }
        assert.equal(method, "DELETE");
        deletes++;
        if (failRevoke) {
          failRevoke = false;
          return route.fulfill({
            status: 503,
            json: { error: "Could not revoke token. Try again." },
          });
        }
        const id = new URL(route.request().url()).pathname.split("/").at(-1);
        tokens = tokens.map((row) =>
          row.id === id ? { ...row, revoked_at: "2026-12-01T14:00:00Z" } : row,
        );
        return route.fulfill({ json: { revoked: true } });
      });
      const page = await context.newPage();
      await page.clock.setFixedTime(now);
      page.setDefaultTimeout(10000);
      const activate = async (locator: Locator) =>
        width === 390 ? locator.tap() : locator.click();
      const open = async () => {
        await openSetting(page, "Lux API tokens");
        await page
          .getByRole("heading", { name: "Lux API tokens", exact: true })
          .waitFor();
      };
      const button = (name: string) =>
        page.getByRole("button", { name, exact: true });
      const leave = async () => {
        await page
          .getByRole("navigation", { name: "Workspace settings" })
          .getByRole("link", { name: "General", exact: true })
          .click();
        await page.locator("#token-editor").waitFor({ state: "detached" });
      };
      const create = button("Create token");
      const submit = button("Generate token");
      const nameField = page.getByLabel("Token name", { exact: true });
      const inspect = async (state: string) => {
        const report = await checkPage(page, policy);
        const contrastProof = await reviewUnmeasuredContrast(
          page,
          report.findings,
        );
        const measured = new Set(contrastProof.map((proof) => proof.selector));
        await writeFile(
          `${output}/${width}-${theme}-${state}.json`,
          JSON.stringify({ ...report, contrastProof }, null, 2),
        );
        await page.screenshot({
          path: `${output}/${width}-${theme}-${state}.png`,
        });
        assert.deepEqual(
          report.findings.filter((finding) => !measured.has(finding.selector)),
          [],
          `${state}: ${JSON.stringify(report.findings)}`,
        );
      };
      await page.goto(app.origin);
      await page.evaluate((mode) => {
        document.documentElement.dataset.mode = mode;
      }, theme);
      await open();
      await page.getByRole("alert").waitFor();
      await inspect("load-error");
      await activate(page.getByRole("button", { name: "Retry", exact: true }));
      await page.getByText("Cursor Mobile", { exact: true }).waitFor();
      assert.equal(
        await page.getByLabel("Token name", { exact: true }).count(),
        0,
      );
      // The ledger shows the actual permissions beside a relative expiry.
      const row = (name: string) =>
        page.locator(".token-entry").filter({ hasText: name });
      const ci = row("GitHub Actions");
      assert.match(
        await ci.locator(".token-expiry").innerText(),
        /Expires in 30 days/,
      );
      assert.deepEqual(
        await ci
          .locator(".tk-trigger code")
          .allTextContents()
          .then((tags) => tags.slice(1)),
        ["run", "read", "write"],
      );
      const custom = row("Discord bot");
      await activate(custom.locator(".tk-trigger"));
      await custom
        .getByText("Read, write, run, clean up", { exact: true })
        .waitFor();
      await custom.getByRole("button", { name: "Hold to revoke" }).waitFor();
      await page.keyboard.press("Escape");
      assert(
        await custom
          .locator(".tk-trigger")
          .evaluate((el) => el === document.activeElement),
      );
      const ended = page.locator("#token-editor summary");
      assert.match(await ended.innerText(), /Expired and revoked \(2\)/);
      assert.equal(await row("Agent setup").isVisible(), false);
      const list = page.getByRole("list", { name: "Active tokens" });
      const bounds = await list.boundingBox();
      assert(bounds && bounds.x >= 0 && bounds.x + bounds.width <= width);
      await inspect("list");
      await saveElementPicture(
        page.locator("#token-editor"),
        `${output}/${width}-${theme}-list.png`,
      );
      await activate(ended);
      const expired = row("Agent setup");
      await activate(expired.locator(".tk-trigger"));
      assert.equal(
        await expired.getByRole("button", { name: /revoke/i }).count(),
        0,
      );
      assert.equal(await expired.getByText(/^Expires /).count(), 0);
      await page.screenshot({ path: `${output}/${width}-${theme}-ended.png` });
      await activate(ended);
      await create.focus();
      await page.keyboard.press("Enter");
      await nameField.waitFor();
      await page.keyboard.press("Enter");
      assert.equal(posts, 0);
      await nameField.fill("Phone automation");
      // People pick an access level, not raw scopes. Read only is the default.
      const level = (name: string) =>
        page.getByRole("radio", { name: new RegExp(`^${name}`) });
      assert.equal(await level("Read only").isChecked(), true);
      assert.equal(await page.getByRole("checkbox").count(), 0);
      await activate(level("Run tests"));
      assert.equal(await button("7 days").getAttribute("aria-pressed"), "true");
      await page
        .locator(".tk-panel")
        .getByText(/^Expires Dec/)
        .waitFor();
      // Single permissions stay one click away and start from the chosen level.
      await activate(
        page.getByRole("button", {
          name: "Choose permissions one by one",
          exact: true,
        }),
      );
      assert.equal(await page.getByRole("checkbox").count(), 9);
      for (const scope of ["read", "write", "run"])
        assert.equal(
          await page
            .getByRole("checkbox", { name: scope, exact: true })
            .getAttribute("aria-checked"),
          "true",
        );
      await activate(
        page.getByRole("button", { name: "Use an access level", exact: true }),
      );
      assert.equal(await level("Run tests").isChecked(), true);
      await activate(page.getByRole("button", { name: "Cancel", exact: true }));
      await create.waitFor();
      await page.waitForFunction(
        () => document.activeElement?.id === "new-token-button",
      );
      await page.keyboard.press("Enter");
      await nameField.waitFor();
      assert.equal(await nameField.inputValue(), "Phone automation");
      assert(await level("Run tests").isChecked());
      assert.equal(posts, 0);
      await inspect("create");
      await activate(submit);
      await page.getByRole("alert").waitFor();
      assert.equal(
        await page.getByLabel("Token name", { exact: true }).inputValue(),
        "Phone automation",
      );
      await inspect("create-error");
      await activate(submit);
      await page.waitForFunction(
        () =>
          document.querySelector<HTMLButtonElement>("#create-token")?.disabled,
      );
      await page.keyboard.press("Enter");
      assert(await button("Close").isDisabled());
      assert(await submit.isDisabled());
      assert.equal(posts, 2, "Repeated submit must not issue another POST.");
      releaseCreate();
      await page
        .getByRole("heading", { name: "Token created", exact: true })
        .waitFor();
      await page
        .getByText("Copy this token now. You won’t see it again.", {
          exact: true,
        })
        .waitFor();
      // The result says how to use the token against this Lux.
      assert.equal(
        await page.locator("#token-usage").textContent(),
        `curl -H "Authorization: Bearer $LUX_TOKEN" ${app.origin}/api/v1/account`,
      );
      await page.getByText(/^Run tests · Expires /).waitFor();
      assert.equal(
        await page
          .getByRole("button", { name: "Create token", exact: true })
          .count(),
        0,
      );
      assert.equal(
        await page.getByLabel("New token (shown once)").inputValue(),
        secret,
      );
      await inspect("result");
      await page.evaluate(() => {
        Object.defineProperty(navigator.clipboard, "writeText", {
          configurable: true,
          value: () => Promise.reject(new Error("denied")),
        });
      });
      await activate(
        page.getByRole("button", { name: "Copy token", exact: true }),
      );
      await page.getByRole("alert").waitFor();
      assert.equal(
        await page.locator("#new-token").evaluate((el) => {
          const field = el as HTMLTextAreaElement;
          return field.value.slice(field.selectionStart, field.selectionEnd);
        }),
        secret,
      );
      await inspect("copy-error");
      await page.evaluate(() => {
        delete (navigator.clipboard as unknown as Record<string, unknown>)
          .writeText;
      });
      await activate(
        page.getByRole("button", { name: "Copy token", exact: true }),
      );
      await page.getByRole("button", { name: "Copied", exact: true }).waitFor();
      assert.equal(
        await page.evaluate(() => navigator.clipboard.readText()),
        secret,
      );
      await page.keyboard.press("Tab");
      assert(
        await button("Done").evaluate((el) => el === document.activeElement),
      );
      await activate(button("Done"));
      await page.waitForFunction(
        () => document.activeElement?.id === "new-token-button",
      );
      await page.locator("#new-token").waitFor({ state: "detached" });
      await leave();
      await open();
      assert.equal(await page.getByLabel("New token (shown once)").count(), 0);
      const cursor = row("Cursor Mobile");
      await activate(cursor.locator(".tk-trigger"));
      const revoke = cursor.getByRole("button", { name: "Hold to revoke" });
      await activate(revoke);
      assert.equal(deletes, 0, "A tap must not revoke a token");
      await revoke.focus();
      await page.keyboard.down("Space");
      await cursor.getByRole("alert").waitFor();
      await page.keyboard.up("Space");
      await inspect("revoke-error");
      await revoke.scrollIntoViewIfNeeded();
      await revoke.hover();
      await page.mouse.down();
      await cursor
        .locator(".tk-trigger")
        .getByText(/Revoked/)
        .waitFor();
      await page.mouse.up();
      assert.equal(await revoke.count(), 0);
      assert.equal(await cursor.isVisible(), true);
      assert.equal(deletes, 2);
      await leave();
      tokens = [
        { ...seed[3]!, expires_at: expires(0.25) },
        { ...seed[4]!, expires_at: expires(1) },
        seed[0]!,
      ];
      await open();
      assert.match(
        await page.locator(".token-expiry").first().innerText(),
        /Expires today/,
      );
      assert.match(
        await page.locator(".token-expiry").nth(1).innerText(),
        /Expires tomorrow/,
      );
      assert.match(await ended.innerText(), /Expired and revoked \(1\)/);
      await leave();
      tokens = [];
      await open();
      await page.getByText("No tokens yet", { exact: true }).waitFor();
      await inspect("empty");
      await leave();
      // Closing a pending create cannot leave an unseen active token behind.
      tokens = [];
      pendingCreate = new Promise<void>((resolve) => {
        releaseCreate = resolve;
      });
      await open();
      await activate(create);
      await page
        .getByLabel("Token name", { exact: true })
        .fill("Phone automation");
      await activate(page.getByRole("radio", { name: /^Run tests/ }));
      await activate(submit);
      await page.waitForFunction(
        () =>
          document.querySelector<HTMLButtonElement>("#create-token")?.disabled,
      );
      await leave();
      const cleaned = page.waitForResponse(
        (response) =>
          response.request().method() === "DELETE" &&
          response.url().endsWith("/api/tokens/new"),
      );
      releaseCreate();
      assert.equal((await cleaned).status(), 200);
      assert.equal(await page.getByLabel("New token (shown once)").count(), 0);
      await context.close();
      receipts.push({
        width,
        theme,
        posts,
        deletes,
        listBounds: bounds,
        accessLevels: 3,
        permissions: 9,
        resultCopied: true,
        focusReturned: true,
      });
    }
  await writeFile(
    `${output}/receipt.json`,
    JSON.stringify(
      {
        passed: true,
        command: "node test/token-dialog-browser.ts",
        synthetic: true,
        paidCalls: 0,
        receipts,
      },
      null,
      2,
    ),
  );
} finally {
  await browser.close();
  await app.close();
  await rm(directory, { recursive: true, force: true });
}
