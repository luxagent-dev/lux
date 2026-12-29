import { openSetting } from "./settings-page.ts";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { chromium } from "playwright";
import { createLux } from "./local-server.ts";
import { checkPage } from "./ui-audit.ts";
import { reviewUnmeasuredContrast } from "./ui-contrast.ts";

const directory = await mkdtemp(join(tmpdir(), "lux-device-ui-"));
const app = await createLux({ directory, worker: false, port: 0 });
const browser = await chromium.launch(
  process.platform === "darwin" ? { channel: "chrome" } : {},
);
const output = "test-results/device-connection";
await mkdir(output, { recursive: true });
const policy = JSON.parse(await readFile("ui-policy.json", "utf8"));
const reports: unknown[] = [];
try {
  for (const width of [390, 1440])
    for (const theme of ["light", "dark"] as const) {
      const page = await browser.newPage({
        viewport: { width, height: 960 },
        colorScheme: theme,
        reducedMotion: "reduce",
        hasTouch: width === 390,
        isMobile: width === 390,
      });
      const capture = async (state: string) => {
        const audit = await checkPage(page, policy);
        const contrastProof = await reviewUnmeasuredContrast(
          page,
          audit.findings,
        );
        await writeFile(
          `${output}/${state}-${width}-${theme}.json`,
          JSON.stringify({ ...audit, contrastProof }, null, 2),
        );
        await page.screenshot({
          path: `${output}/${state}-${width}-${theme}.png`,
        });
        assert.deepEqual(
          audit.findings.filter(
            (finding) =>
              !contrastProof.some(
                (proof) => proof.selector === finding.selector,
              ),
          ),
          [],
          JSON.stringify(audit.findings),
        );
      };
      const failures: string[] = [];
      page.on("pageerror", (error) => failures.push(error.message));
      await page.route("**/api/state*", async (route) => {
        const response = await route.fetch();
        await route.fulfill({
          json: { ...(await response.json()), hosted: true },
        });
      });
      let releaseCreate!: () => void;
      const creating = new Promise<void>((resolve) => {
        releaseCreate = resolve;
      });
      let disconnected = false,
        createFails = true;
      const laptopId = randomUUID();
      await page.route("**/api/connections", (route) =>
        route.fulfill({
          json: [
            {
              id: laptopId,
              name: "Codex",
              device_name: "Laptop",
              redirect_uri: "http://127.0.0.1:65036/callback",
              scopes: ["read", "write", "run"],
              expires_at: "2099-12-15T13:51:00Z",
              revoked_at: disconnected ? new Date().toISOString() : null,
              last_used_at: "2026-12-01T12:00:00Z",
              mcp_verified_at: "2026-12-01T12:00:00Z",
            },
          ],
        }),
      );
      await page.route(`**/api/connections/${laptopId}`, async (route) => {
        assert.equal(route.request().method(), "DELETE");
        disconnected = true;
        await route.fulfill({ json: { revoked: true } });
      });
      let attempt: any,
        proofStatus = "waiting";
      await page.route("**/api/connection-requests", async (route) => {
        if (createFails) {
          createFails = false;
          await creating;
          await route.fulfill({
            status: 503,
            json: { error: "Setup is temporarily unavailable." },
          });
          return;
        }
        const body = route.request().postDataJSON();
        assert.equal(body.deviceName, "Mac mini");
        attempt = {
          ...body,
          status: "waiting",
          expiresAt: new Date(Date.now() + 600000).toISOString(),
        };
        await route.fulfill({ status: 201, json: attempt });
      });
      await page.route("**/api/connection-requests/*", (route) =>
        route.fulfill({
          json: {
            ...attempt,
            status: proofStatus,
            ...(proofStatus === "ready"
              ? {
                  verifiedAt: new Date().toISOString(),
                  connection: {
                    id: randomUUID(),
                    name: "Codex",
                    expiresAt: "2099-12-15T13:51:00Z",
                  },
                }
              : {}),
          },
        }),
      );
      // Hold the ten-second poll without stopping rendering or page checks.
      await page.addInitScript(() => {
        const start = window.setTimeout;
        const cancel = window.clearTimeout;
        const held = new Map<number, () => void>();
        let id = 0;
        window.setTimeout = ((
          run: () => void,
          ms?: number,
          ...args: unknown[]
        ) => {
          if (ms !== 10_000) return start(run, ms, ...args);
          // Native timer IDs are positive.
          held.set(--id, run);
          return id;
        }) as typeof setTimeout;
        window.clearTimeout = ((timer?: number) => {
          if (timer !== undefined && held.delete(timer)) return;
          cancel(timer);
        }) as typeof clearTimeout;
        Object.assign(window, {
          poll() {
            for (const [timer, run] of held) {
              if (held.delete(timer)) run();
            }
          },
        });
      });
      await page.goto(app.origin);
      await page.evaluate((value) => {
        document.documentElement.dataset.mode = value;
      }, theme);
      await openSetting(page, "Agent access");
      await page
        .getByRole("heading", { name: "Codex · Laptop", exact: true })
        .waitFor();
      assert.equal(
        await page.getByText("Ready on this device", { exact: true }).count(),
        0,
      );
      assert(await page.getByText(/Last used/).isVisible());
      await capture("initial");
      await page
        .getByRole("navigation", { name: "Workspace settings" })
        .getByRole("link", { name: "General", exact: true })
        .click();
      // The owner changed the administrator to an operator with Settings open.
      await page.route(
        "**/api/connections",
        (route) =>
          route.fulfill({
            status: 403,
            json: {
              error: "Your workspace role does not permit this operation.",
            },
          }),
        { times: 1 },
      );
      await openSetting(page, "Agent access");
      await page.getByText("Ask your Lux administrator for access.").waitFor();
      assert.equal(
        await page.getByRole("button", { name: "Try again" }).count(),
        0,
      );
      await page
        .getByRole("navigation", { name: "Workspace settings" })
        .getByRole("link", { name: "General", exact: true })
        .click();
      await page.route(
        "**/api/connections",
        (route) => route.fulfill({ json: [] }),
        { times: 1 },
      );
      await openSetting(page, "Agent access");
      const empty = page.getByText("No agent applications are connected.");
      await empty.waitFor();
      await page.getByLabel("Device name", { exact: true }).fill("Mac mini");
      const connectButton = page.getByRole("button", {
        name: "Connect this device",
        exact: true,
      });
      if (width === 390) await connectButton.tap();
      else await connectButton.click();
      await page
        .getByRole("button", { name: "Preparing connection…", exact: true })
        .waitFor();
      await capture("creating");
      releaseCreate();
      await page
        .getByRole("alert")
        .getByText("Setup is temporarily unavailable.")
        .waitFor();
      await capture("error");
      await page
        .getByRole("button", { name: "Connect this device", exact: true })
        .focus();
      await page.keyboard.press("Enter");
      const check = page.getByRole("button", {
        name: "Check connection",
        exact: true,
      });
      await check.waitFor();
      await capture("waiting");
      assert.equal(
        await page.getByText("Ready on this device", { exact: true }).count(),
        0,
      );
      const nextStatus = () =>
        page
          .waitForResponse(`**/api/connection-requests/${attempt.id}`)
          .then((response) => response.json());
      const waiting = nextStatus();
      await check.click();
      assert.equal((await waiting).status, "waiting");
      await check.waitFor();
      assert.equal(
        await page.getByText("Ready on this device", { exact: true }).count(),
        0,
      );
      await page.route(
        "**/api/connections",
        (route) =>
          route.fulfill({
            status: 503,
            json: { error: "Applications unavailable." },
          }),
        { times: 1 },
      );
      proofStatus = "ready";
      await page
        .getByRole("button", { name: "Check connection", exact: true })
        .click();
      await page.getByText("Ready on this device", { exact: true }).waitFor();
      await page.getByText("Applications unavailable.").waitFor();
      assert.equal(await empty.count(), 0);
      await page
        .locator(".connection-applications")
        .getByRole("button", { name: "Try again" })
        .click();
      await page
        .getByRole("heading", { name: "Codex · Laptop", exact: true })
        .waitFor();
      await capture("ready");
      await page
        .getByRole("button", { name: "Disconnect", exact: true })
        .click();
      await page.getByText("Disconnected", { exact: true }).waitFor();
      assert(disconnected);
      await capture("disconnected");
      await page
        .getByRole("navigation", { name: "Workspace settings" })
        .getByRole("link", { name: "General", exact: true })
        .click();
      proofStatus = "disconnected";
      await openSetting(page, "Agent access");
      await page
        .getByRole("button", { name: "Connect this device", exact: true })
        .waitFor();
      assert.equal(
        await page.getByText("Ready on this device", { exact: true }).count(),
        0,
      );
      await page
        .getByLabel("Agent application", { exact: true })
        .selectOption("other");
      await page.getByLabel("Device name", { exact: true }).fill("Mac mini");
      proofStatus = "waiting";
      await page
        .getByRole("button", { name: "Connect this device", exact: true })
        .click();
      await page.getByText("Setup request", { exact: true }).click();
      const prompt = await page
        .getByLabel("Setup request", { exact: true })
        .inputValue();
      assert(prompt.includes("remote HTTP MCP setup with OAuth"));
      assert(!prompt.includes("codex mcp add"));
      await capture("manual");
      proofStatus = "expired";
      await page
        .getByRole("button", { name: "Check connection", exact: true })
        .click();
      await page.getByText("Setup request expired.", { exact: true }).waitFor();
      await capture("expired");

      // A fresh request should become ready without a button press.
      await page
        .getByRole("button", { name: "Try again", exact: true })
        .click();
      proofStatus = "waiting";
      await connectButton.click();
      await check.waitFor();
      proofStatus = "ready";
      const poll = nextStatus();
      await page.evaluate("poll()");
      assert.equal((await poll).status, "ready");
      await page.getByText("Ready on this device", { exact: true }).waitFor();
      assert.deepEqual(failures, []);
      reports.push({
        width,
        theme,
        oldDeviceDidNotVerify: true,
        retry: true,
        verified: true,
        disconnected,
        states: [
          "initial",
          "creating",
          "error",
          "waiting",
          "ready",
          "disconnected",
          "manual",
          "expired",
        ],
        touch: width === 390,
        keyboard: true,
        fixtureResponses: true,
      });
      await page.close();
    }
  await writeFile(
    `${output}/receipt.json`,
    JSON.stringify(
      { command: "node test/device-connection-browser.ts", reports },
      null,
      2,
    ),
  );
} finally {
  await browser.close();
  await app.close();
  await rm(directory, { recursive: true, force: true });
}
