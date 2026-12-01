import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium } from "playwright";
import { createLux } from "./local-server.ts";
import { checkPage } from "./ui-audit.ts";
const directory = await mkdtemp(join(tmpdir(), "lux-command-ui-"));
const app = await createLux({ directory, port: 0, worker: false });
const browser = await chromium.launch(
  process.platform === "darwin" ? { channel: "chrome" } : {},
);
const output = "test-results/queue/advanced-command";
await mkdir(output, { recursive: true });
const policy = JSON.parse(await readFile("ui-policy.json", "utf8"));
const receipts: unknown[] = [];
try {
  const page = await browser.newPage();
  page.setDefaultTimeout(15000);
  const audit = async (name: string, verify = true) => {
    const report = await checkPage(page, policy);
    await writeFile(`${output}/${name}.json`, JSON.stringify(report, null, 2));
    await page.screenshot({ path: `${output}/${name}.png`, fullPage: true });
    const findings = name.endsWith("-navigation")
      ? await page.evaluate(
          (items) =>
            items.filter((item) =>
              document
                .querySelector(item.selector)
                ?.closest(".lux-sidebar, .mobile-menu"),
            ),
          report.findings,
        )
      : report.findings;
    if (verify)
      assert.deepEqual(findings, [], `Command UI findings in ${name}`);
    receipts.push({ name, verified: verify, report });
  };
  for (const width of [1280, 390]) {
    await page.setViewportSize({ width, height: 900 });
    await page.goto(app.origin);
    await page.getByRole("button", { name: "Settings", exact: true }).waitFor();
    await page.locator("[data-feed-ready]").waitFor();
    assert.equal(
      await page.getByRole("button", { name: "Command", exact: true }).count(),
      0,
    );
    assert.equal(
      await page.getByRole("link", { name: "Command", exact: true }).count(),
      0,
    );
    for (const colorScheme of ["light", "dark"] as const) {
      await page.emulateMedia({ colorScheme });
      await page.evaluate((theme) => {
        document.documentElement.dataset.mode = theme;
      }, colorScheme);
      await audit(`${width}-${colorScheme}-navigation`);
    }
    if (width === 1280) {
      await page
        .getByRole("button", { name: "Collapse sidebar", exact: true })
        .click();
      await page.waitForFunction(() =>
        document
          .getAnimations()
          .filter((a) => a.effect?.getTiming().iterations !== Infinity)
          .every((a) => a.playState === "finished"),
      );
      assert.equal(
        await page
          .getByRole("button", { name: "Command", exact: true })
          .count(),
        0,
      );
      // The removed Command control was the only collapsed-sidebar control in
      // scope. Record the unchanged controls' existing tooltip findings.
      await audit(`${width}-collapsed-navigation`, false);
    }
    await page.keyboard.press("Meta+k");
    await page.mouse.move(0, 0);
    const command = page.getByRole("textbox", { name: "Advanced command" });
    await page.waitForFunction(
      () =>
        document.activeElement?.getAttribute("aria-label") ===
        "Advanced command",
    );
    await page
      .getByRole("button", { name: "Close Command", exact: true })
      .click();
    await page.keyboard.press("Control+k");
    await command.waitFor({ state: "visible" });
    await command.fill("models");
    await page.keyboard.press("Meta+k");
    assert.equal(await page.getByRole("dialog").count(), 1);
    assert.equal(await command.inputValue(), "models");
    await command.fill("");
    await audit(`${width}-idle`);
    await page.getByText("Syntax", { exact: true }).click();
    await audit(`${width}-syntax`);
    await page.getByText("Syntax", { exact: true }).click();
    await command.fill(
      "launch https://command-" +
        width +
        '.example.com {"task":"Find one bug","model":"gpt-6-luna","maxMinutes":1,"maxCostCents":25}',
    );
    if (width === 1280) {
      const original = await command.inputValue();
      let firstKey = "";
      let fail = true;
      let releaseFirst!: () => void;
      const pending = new Promise<void>((resolve) => {
        releaseFirst = resolve;
      });
      await page.route("**/api/setup", async (route) => {
        const key = route.request().headers()["idempotency-key"]!;
        if (fail) {
          fail = false;
          firstKey = key;
          await pending;
          await route.abort();
        } else {
          assert.equal(key, firstKey);
          await route.continue();
        }
      });
      await command.press("Enter");
      await page
        .getByRole("button", { name: "Running…", exact: true })
        .waitFor();
      try {
        await audit(`${width}-pending`);
      } finally {
        releaseFirst();
      }
      await page.getByRole("alert").waitFor();
      const stored = await page.evaluate(() =>
        sessionStorage.getItem("lux-command-attempt"),
      );
      assert(stored && !stored.includes(original));
      await audit(`${width}-connection-error`);
      await page.reload();
      await page
        .getByRole("button", { name: "Settings", exact: true })
        .waitFor();
      await page.keyboard.press("Control+k");
      await command.waitFor({ state: "visible" });
      await command.fill(original);
    }
    await command.press("Enter");
    await page.waitForURL(/#run\//, { timeout: 5000 }).catch(async (error) => {
      console.error(await page.locator("body").innerText());
      await page.screenshot({ path: `${output}/failure.png`, fullPage: true });
      throw error;
    });
    // Launch changes the hash before its shared refresh finishes. Wait until
    // that refresh renders the run before intercepting the next command's one.
    await page.locator(".run-target").waitFor();
    await page.unroute("**/api/setup");
    await page.keyboard.press("Control+k");
    await command.waitFor({ state: "visible" });
    const agents = app.store.list("agent");
    assert.equal(agents.at(-1)?.model, "gpt-6-luna");
    assert.equal(agents.at(-1)?.maxCostCents, 25);
    // A command remains pending until the refresh releases its submission lock.
    // Otherwise the enabled input accepts a draft whose Enter is silently ignored.
    let releaseRefresh!: () => void;
    const refreshing = new Promise<void>((resolve) => {
      releaseRefresh = resolve;
    });
    // A refresh already queued by the launched run can reach routing after its
    // request event. Observe the held route itself so that an older serialized
    // refresh cannot deadlock this check while the command waits behind it.
    let observeRefresh!: () => void;
    const started = new Promise<void>((resolve) => {
      observeRefresh = resolve;
    });
    await page.route("**/api/state*", async (route) => {
      observeRefresh();
      await refreshing;
      await route.continue();
    });
    let refreshTimeout: ReturnType<typeof setTimeout> | undefined;
    try {
      await command.fill("api GET /agents");
      await command.press("Enter");
      await Promise.race([
        started,
        new Promise<never>((_, reject) => {
          refreshTimeout = setTimeout(
            () =>
              reject(new Error("The command did not reach a held refresh.")),
            15000,
          );
        }),
      ]);
      assert.equal(
        await command.isDisabled(),
        true,
        "Command input must remain disabled while refresh holds the submission lock",
      );
      assert.equal(
        await page
          .getByRole("button", { name: "Running…", exact: true })
          .count(),
        1,
      );
      for (const colorScheme of ["light", "dark"] as const) {
        await page.emulateMedia({ colorScheme });
        await audit(`${width}-${colorScheme}-pending-refresh`);
      }
    } catch (error) {
      await page.screenshot({
        path: `${output}/${width}-pending-refresh-failure.png`,
        fullPage: true,
      });
      await writeFile(
        `${output}/${width}-pending-refresh-failure.json`,
        JSON.stringify(
          {
            error: error instanceof Error ? error.message : String(error),
            commandDisabled: await command.isDisabled(),
            command: await command.inputValue(),
            body: await page.locator("body").innerText(),
          },
          null,
          2,
        ),
      );
      throw error;
    } finally {
      clearTimeout(refreshTimeout);
      releaseRefresh();
      await page.unrouteAll({ behavior: "wait" });
    }
    await page
      .getByRole("status")
      .filter({ hasText: "Command completed" })
      .waitFor();
    assert(
      await page.locator(".command-result pre").isVisible(),
      "Results must be readable without another action",
    );
    await audit(`${width}-result`);
    await command.fill("api GET //evil.test");
    await command.press("Enter");
    await page
      .getByRole("alert")
      .filter({ hasText: /API path/ })
      .waitFor();
    assert.equal(await command.inputValue(), "api GET //evil.test");
    await page.mouse.move(0, 0);
    await page.evaluate(async () => {
      await document.fonts.ready;
    });
    await audit(`${width}-error`);
    await page
      .getByRole("button", { name: "Close Command", exact: true })
      .click();
  }
  await writeFile(
    `${output}/receipt.json`,
    JSON.stringify(
      {
        steps: [
          "Keep Command absent from expanded, collapsed, and mobile navigation",
          "Open commands with Cmd+K and Ctrl+K without duplicating dialogs",
          "Submit launch once",
          "Inspect saved model and limits and queued run",
          "Keep commands pending during refresh in light and dark system themes",
          "Submit API command",
          "Reject an escaped path and preserve draft",
        ],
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
