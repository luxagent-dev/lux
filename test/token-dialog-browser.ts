import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium, type Locator } from "playwright";
import { createLux } from "./local-server.ts";
import { checkPage } from "./ui-audit.ts";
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
const expires = (days: number) =>
  new Date(Date.now() + days * 86400000).toISOString();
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
    expires_at: expires(15),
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
  for (const width of [390, 1440])
    for (const theme of ["dark", "light"] as const) {
      const context = await browser.newContext({
        viewport: { width, height: width === 390 ? 672 : 900 },
        deviceScaleFactor: 2,
        colorScheme: theme,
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
            scopes: ["read", "run"],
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
      page.setDefaultTimeout(10000);
      const activate = async (locator: Locator) =>
        width === 390 ? locator.tap() : locator.click();
      const open = async () => {
        await activate(
          page.getByRole("button", { name: "Settings", exact: true }),
        );
        await activate(
          page.getByRole(width === 390 ? "button" : "menuitem", {
            name: "Lux API tokens",
            exact: true,
          }),
        );
        await page
          .getByRole("heading", { name: "Lux API tokens", exact: true })
          .waitFor();
        await page
          .getByText("Let scripts and agents access Lux.", {
            exact: true,
          })
          .waitFor();
      };
      const inspect = async (state: string) => {
        const report = await checkPage(page, policy);
        await writeFile(
          `${output}/${width}-${theme}-${state}.json`,
          JSON.stringify(report, null, 2),
        );
        await page.screenshot({
          path: `${output}/${width}-${theme}-${state}.png`,
        });
        assert.deepEqual(
          report.findings,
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
      const list = page.locator("#token-list");
      const bounds = await list.boundingBox();
      assert(bounds && bounds.y + bounds.height <= page.viewportSize()!.height);
      await inspect("list");
      await activate(
        page.getByRole("button", { name: "New token", exact: true }),
      );
      await page
        .getByLabel("Token name", { exact: true })
        .fill("Phone automation");
      await page
        .getByRole("checkbox", { name: "Start and control runs", exact: true })
        .check();
      assert.equal(await page.getByRole("checkbox").count(), 7);
      await activate(page.getByRole("button", { name: "Cancel", exact: true }));
      assert.equal(
        await page
          .getByRole("button", { name: "New token", exact: true })
          .evaluate((el) => el === document.activeElement),
        true,
      );
      await activate(
        page.getByRole("button", { name: "New token", exact: true }),
      );
      assert.equal(
        await page.getByLabel("Token name", { exact: true }).inputValue(),
        "Phone automation",
      );
      assert.equal(
        await page
          .getByRole("checkbox", {
            name: "Start and control runs",
            exact: true,
          })
          .getAttribute("aria-checked"),
        "true",
      );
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
          .getByRole("button", { name: "Close Create token", exact: true })
          .isDisabled(),
        false,
      );
      if (width === 390) await page.touchscreen.tap(2, 2);
      else await page.mouse.click(2, 2);
      assert.equal(await page.getByRole("dialog").count(), 1);
      assert.equal(posts, 2, "Repeated submit must not issue another POST.");
      releaseCreate();
      await page
        .getByRole("heading", { name: "Token created", exact: true })
        .waitFor();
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
      await cursor.getByText("Revoked", { exact: true }).waitFor();
      assert.equal(await cursor.getByRole("button").count(), 0);
      assert.equal(deletes, 2);
      await page.keyboard.press("Escape");
      await page.locator("#token-editor").waitFor({ state: "hidden" });
      tokens = [];
      await open();
      await page.getByText("No tokens.", { exact: true }).waitFor();
      await inspect("empty");
      await page
        .getByRole("button", { name: "Close Lux API tokens", exact: true })
        .click();
      tokens = Array.from({ length: 20 }, (_, index) => ({
        ...seed[1]!,
        id: `long-${index}`,
        name: `${index + 1}. Release verification for the customer workspace in North America`.padEnd(
          100,
          "x",
        ),
      }));
      await open();
      await page.getByText(tokens[19]!.name, { exact: true }).waitFor();
      await page
        .getByText(tokens[19]!.name, { exact: true })
        .scrollIntoViewIfNeeded();
      await inspect("long-list");
      if (width === 1440) {
        await page.setViewportSize({ width: 720, height: 450 });
        await inspect("reflow-list");
        await activate(
          page.getByRole("button", { name: "New token", exact: true }),
        );
        await inspect("reflow-create");
        const action = await page.locator("#create-token").boundingBox();
        assert(action && action.y + action.height <= 450);
        await activate(
          page.getByRole("button", { name: "Cancel", exact: true }),
        );
      }
      await page
        .getByRole("button", { name: "Close Lux API tokens", exact: true })
        .click();
      await page.setViewportSize({ width, height: width === 390 ? 672 : 900 });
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
      await page
        .getByRole("checkbox", { name: "Start and control runs", exact: true })
        .check();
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
        permissions: 7,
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
