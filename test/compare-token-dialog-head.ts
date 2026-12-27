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
const output = "test-results/pair-token-dialog-head";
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
          .getByRole("heading", { name: "API tokens", exact: true })
          .waitFor();
        await page
          .getByText("Let scripts and agents use Lux.", {
            exact: true,
          })
          .waitFor();
      };
      // New token goes away when it is pressed. The focus stays in the window,
      // and shows where it is only to someone who uses the keyboard.
      const focusAfterPress = async (keyboard: boolean) => {
        await page.waitForFunction(
          () => !!document.activeElement?.closest(".lux-dialog"),
        );
        // The dialog takes the focus after the button is gone.
        await page.evaluate(
          () =>
            new Promise((done) =>
              requestAnimationFrame(() => requestAnimationFrame(done)),
            ),
        );
        assert.deepEqual(
          await page.evaluate(() => ({
            focus:
              document.activeElement!.getAttribute("role") ||
              document.activeElement!.id,
            outline: getComputedStyle(
              document.querySelector("#token-editor .dialog-close")!,
            ).outlineStyle,
          })),
          keyboard
            ? { focus: "token-name", outline: "none" }
            : { focus: "dialog", outline: "none" },
        );
      };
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
      await activate(
        page.getByRole("button", { name: "Retry loading tokens", exact: true }),
      );
      await page.getByText("Cursor Mobile", { exact: true }).waitFor();
      assert.equal(
        await page.getByLabel("Token name", { exact: true }).count(),
        0,
      );
      // The ledger shows the actual permissions beside a relative expiry.
      const ci = page
        .locator(".token-row")
        .filter({ hasText: "GitHub Actions" });
      await ci.getByText("Run, read, write", { exact: true }).waitFor();
      assert.match(
        await ci.locator(".token-expiry").innerText(),
        /Expires in 30 days/,
      );
      const custom = page
        .locator(".token-row")
        .filter({ hasText: "Discord bot" });
      await custom
        .getByText("Read, write, run, clean up", { exact: true })
        .waitFor();
      assert.equal(
        await custom.getByRole("button", { name: "Revoke" }).count(),
        1,
      );
      // Tokens that no longer work fold away, so active tokens read first.
      const ended = page.getByRole("button", {
        name: "2 expired and revoked",
        exact: true,
      });
      assert.equal(await ended.getAttribute("aria-expanded"), "false");
      assert.equal(
        await page.getByText("Agent setup", { exact: true }).isVisible(),
        false,
      );
      const list = page.locator("#token-list");
      const bounds = await list.boundingBox();
      assert(bounds && bounds.y + bounds.height <= page.viewportSize()!.height);
      const dialog = page.locator("#token-editor");
      assert.equal(await dialog.locator(".dialog-footer").count(), 0);
      assert.equal(
        await dialog
          .locator(".dialog-heading")
          .getByRole("button", { name: "New token", exact: true })
          .count(),
        1,
      );
      const dialogBounds = await dialog.boundingBox();
      assert(dialogBounds && dialogBounds.width <= 520);
      const revoke = custom.getByRole("button", {
        name: "Revoke",
        exact: true,
      });
      await page.mouse.move(0, 0);
      if (width === 1440) {
        assert.equal(
          await revoke.evaluate(
            (el) => getComputedStyle(el.closest(".actions")!).opacity,
          ),
          "0",
        );
        await custom.hover();
        await page.waitForFunction(() => {
          const actions = document.querySelector(".token-row:hover .actions");
          return actions && getComputedStyle(actions).opacity === "1";
        });
        assert.equal(
          await revoke.evaluate(
            (el) => getComputedStyle(el.closest(".actions")!).opacity,
          ),
          "1",
        );
        await page.mouse.move(0, 0);
        await revoke.focus();
        // Reduced motion keeps a 0.01ms transition, which needs a frame.
        await page.waitForFunction(() => {
          const actions = document.activeElement?.closest(".actions");
          return actions && getComputedStyle(actions).opacity === "1";
        });
        assert.equal(
          await revoke.evaluate(
            (el) => getComputedStyle(el.closest(".actions")!).opacity,
          ),
          "1",
        );
        await page
          .getByRole("button", { name: "New token", exact: true })
          .focus();
        await custom.hover();
      } else {
        assert.equal(
          await revoke.evaluate(
            (el) => getComputedStyle(el.closest(".actions")!).opacity,
          ),
          "1",
        );
      }
      await inspect("list");
      await saveElementPicture(
        page.locator("[role=dialog]"),
        `${output}/${width}-${theme}-list-dialog.png`,
      );
      await activate(ended);
      // An expired token cannot be used, so it must not look active.
      const expired = page
        .locator(".token-row")
        .filter({ hasText: "Agent setup" });
      await expired.getByText("Expired", { exact: true }).waitFor();
      assert.equal(await expired.getByRole("button").count(), 0);
      assert.equal(await expired.getByText(/^Expires /).count(), 0);
      await page.screenshot({ path: `${output}/${width}-${theme}-ended.png` });
      await activate(ended);
      // Closing the list shrinks the centered dialog, which moves New token by
      // more than its height. A click aimed before then lands outside it.
      await expired.waitFor({ state: "hidden" });
      await activate(
        page.getByRole("button", { name: "New token", exact: true }),
      );
      await page
        .getByRole("heading", { name: "New token", exact: true })
        .waitFor();
      await focusAfterPress(false);
      await activate(page.getByRole("button", { name: "Cancel", exact: true }));
      await page
        .getByRole("button", { name: "New token", exact: true })
        .focus();
      await page.keyboard.press("Enter");
      await page
        .getByRole("heading", { name: "New token", exact: true })
        .waitFor();
      await focusAfterPress(true);
      // A second Enter, as from a held key, must not close the window.
      await page.keyboard.press("Enter");
      await focusAfterPress(true);
      assert.equal(posts, 0);
      await page
        .getByLabel("Token name", { exact: true })
        .fill("Phone automation");
      // People pick an access level, not raw scopes. Read only is the default.
      const level = (name: string) =>
        page.getByRole("radio", { name: new RegExp(`^${name}`) });
      assert.equal(await level("Read only").isChecked(), true);
      assert.equal(await page.getByRole("checkbox").count(), 0);
      await activate(level("Run tests"));
      assert.equal(
        await page
          .getByRole("radio", { name: "7 days", exact: true })
          .isChecked(),
        true,
      );
      await page.getByText(/^Stops working /).waitFor();
      // Single permissions stay one click away and start from the chosen level.
      await activate(
        page.getByRole("button", {
          name: "Choose permissions one by one",
          exact: true,
        }),
      );
      assert.equal(await page.getByRole("checkbox").count(), 9);
      for (const scope of [
        "Read records and evidence",
        "Create and edit projects and agents",
        "Start and control runs",
      ])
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
      assert.equal(
        await page
          .getByRole("button", { name: "New token", exact: true })
          .evaluate((el) => el === document.activeElement),
        true,
      );
      // The name is kept. With the keyboard, a second Enter must not create the
      // token.
      await page.keyboard.press("Enter");
      await page
        .getByRole("heading", { name: "New token", exact: true })
        .waitFor();
      await page.evaluate(
        () =>
          new Promise((done) =>
            requestAnimationFrame(() => requestAnimationFrame(done)),
          ),
      );
      await page.keyboard.press("Enter");
      await page.waitForTimeout(300);
      assert.equal(posts, 0, "A second Enter must not create the token.");
      await activate(page.getByRole("button", { name: "Cancel", exact: true }));
      await activate(
        page.getByRole("button", { name: "New token", exact: true }),
      );
      assert.equal(
        await page.getByLabel("Token name", { exact: true }).inputValue(),
        "Phone automation",
      );
      assert.equal(await level("Run tests").isChecked(), true);
      await inspect("create");
      await activate(
        page.getByRole("button", { name: "Create token", exact: true }),
      );
      await page.getByRole("alert").waitFor();
      assert.equal(
        await page.getByLabel("Token name", { exact: true }).inputValue(),
        "Phone automation",
      );
      await inspect("create-error");
      await activate(
        page.getByRole("button", { name: "Create token", exact: true }),
      );
      await page.waitForFunction(
        () =>
          document.querySelector<HTMLButtonElement>("#create-token")?.disabled,
      );
      await page.keyboard.press("Enter");
      assert.equal(await page.getByRole("dialog").count(), 1);
      assert.equal(
        await page
          .getByRole("button", { name: "Close New token", exact: true })
          .isDisabled(),
        false,
      );
      if (width === 390) await page.touchscreen.tap(2, 2);
      else await page.mouse.click(2, 2);
      assert.equal(await page.getByRole("dialog").count(), 1);
      assert.equal(posts, 2, "Repeated submit must not issue another POST.");
      releaseCreate();
      await page
        .getByRole("heading", {
          name: "Phone automation is ready",
          exact: true,
        })
        .waitFor();
      await page
        .getByText("Copy it now. Lux won’t show it again.", { exact: true })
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
      for (let i = 0; i < 8; i++) {
        await page.keyboard.press("Tab");
        assert.equal(
          await page.evaluate(
            () => !!document.activeElement?.closest("#token-editor"),
          ),
          true,
        );
      }
      await activate(page.getByRole("button", { name: "Done", exact: true }));
      await page.locator("#token-editor").waitFor({ state: "hidden" });
      await open();
      assert.equal(await page.getByLabel("New token (shown once)").count(), 0);
      const cursor = page
        .locator(".token-row")
        .filter({ hasText: "Cursor Mobile" });
      await activate(
        cursor.getByRole("button", { name: "Revoke", exact: true }),
      );
      await cursor.getByRole("alert").waitFor();
      await inspect("revoke-error");
      await activate(
        cursor.getByRole("button", { name: "Revoke", exact: true }),
      );
      // A row revoked now stays in place, so the list does not jump.
      await cursor.getByText("Revoked", { exact: true }).waitFor();
      assert.equal(await cursor.getByRole("button").count(), 0);
      assert.equal(await cursor.isVisible(), true);
      assert.equal(deletes, 2);
      await page.keyboard.press("Escape");
      await page.locator("#token-editor").waitFor({ state: "hidden" });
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
      await page
        .getByRole("button", { name: "1 revoked", exact: true })
        .waitFor();
      await page.keyboard.press("Escape");
      await page.locator("#token-editor").waitFor({ state: "hidden" });
      tokens = [];
      await open();
      await page.getByText("No tokens yet", { exact: true }).waitFor();
      await page
        .getByText(
          "Create one for each script or agent. Lux shows each token once.",
          { exact: true },
        )
        .waitFor();
      assert.equal(
        await page
          .getByRole("button", { name: "New token", exact: true })
          .count(),
        1,
      );
      await inspect("empty");
      await page
        .getByRole("button", { name: "Close API tokens", exact: true })
        .click();
      // Closing a pending create cannot leave an unseen active token behind.
      tokens = [];
      pendingCreate = new Promise<void>((resolve) => {
        releaseCreate = resolve;
      });
      await open();
      await activate(
        page.getByRole("button", { name: "New token", exact: true }),
      );
      await page
        .getByLabel("Token name", { exact: true })
        .fill("Phone automation");
      await activate(page.getByRole("radio", { name: /^Run tests/ }));
      await activate(
        page.getByRole("button", { name: "Create token", exact: true }),
      );
      await page.waitForFunction(
        () =>
          document.querySelector<HTMLButtonElement>("#create-token")?.disabled,
      );
      await page.keyboard.press("Escape");
      await page.locator("#token-editor").waitFor({ state: "hidden" });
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
        keyboardContained: true,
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
