import { releaseCases } from "../scripts/test-cases.mjs";
import { nameAgent } from "./agent-actions.ts";
import { openSetting } from "./settings-page.ts";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium } from "playwright";
import { createLux } from "./local-server.ts";
import { agentSchema, projectSchema } from "../src/domain.ts";
import { checkPage, expectUI, uiPolicy } from "./ui-audit.mjs";

const output = "artifacts/performance/deferred";
const auditUI = process.argv.includes("--ui");
await mkdir(output, { recursive: true });
const directory = await mkdtemp(join(tmpdir(), "lux-deferred-"));
const app = await createLux({ directory, worker: false, port: 0 });
const browser = await chromium.launch(
  process.platform === "darwin" ? { channel: "chrome" } : {},
);
const project = app.store.insert(
  "project",
  projectSchema.parse({ name: "Recovery", origin: "https://example.test" }),
);
const agent = app.store.insert(
  "agent",
  agentSchema.parse({
    name: "Recovery agent",
    task: "Check account access.",
    projectId: project.id,
  }),
);
const run = await app.runner.startRun(agent.id);
app.store.update("run", run.id, { state: "completed" });
const finding = app.store.insert("finding", {
  projectId: project.id,
  runId: run.id,
  title: "Saved text is missing",
  severity: "medium",
  surface: "/account",
  expected: "Saved text remains after reload.",
  actual: "Saved text is missing after reload.",
  basis: "The saved text must remain.",
  steps: "Save text and reload.",
  evidenceIds: [],
  status: "confirmed",
  fingerprint: "deferred-recovery",
});
const results: unknown[] = [];
const failures: unknown[] = [];
const uiFindings: {
  width: number;
  colorScheme: string;
  view: string;
  state: string;
  findings: unknown[];
}[] = [];
try {
  // The fix panel's code loads with its page, not after the page's own reads.
  for (const [hash, read] of [
    [`agent/${agent.id}`, `**/api/agents/${agent.id}`],
    [`finding/${finding.id}`, `**/api/findings/${finding.id}/queue`],
  ] as const) {
    const page = await browser.newPage();
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    await page.route(read, async (route) => {
      await held;
      await route.continue();
    });
    const code = page.waitForRequest("**/chunks/repairs-*.js");
    await page.goto(`${app.origin}/#${hash}`);
    await code;
    release();
    await page
      .getByRole("status", { name: "Loading" })
      .first()
      .waitFor({ state: "detached" });
    await page.close();
  }
  for (const [width, colorScheme] of releaseCases([390, 1440], [
    "light",
    "dark",
  ] as const)) {
    for (const view of ["agent", "finding", "connections"] as const) {
      const context = await browser.newContext({
        viewport: { width, height: 900 },
        colorScheme,
      });
      const page = await context.newPage();
      const name = `${width}-${colorScheme}-${view}`;
      let release!: () => void;
      const pending = new Promise<void>((resolve) => {
        release = resolve;
      });
      const audit = async (state: string) => {
        await page.mouse.move(0, 0);
        await page.waitForTimeout(200);
        const path = `${output}/${name}-${state}`;
        await page.screenshot({ path: `${path}.png`, fullPage: true });
        if (!auditUI) return;
        const report = await checkPage(page, uiPolicy);
        await writeFile(`${path}.json`, JSON.stringify(report, null, 2));
        uiFindings.push({ width, colorScheme, view, state, ...report });
        await expectUI(
          page,
          {
            attach: async (_name: string, attachment: { body: string }) =>
              writeFile(`${path}-attachment.json`, attachment.body),
          },
          uiPolicy,
        ).catch((cause: unknown) => {
          if (!report.findings.length) throw cause;
        });
      };
      try {
        if (view === "connections") {
          await page.route("**/api/account/webhooks", (route) =>
            route.fulfill({ json: [] }),
          );
          const chunk = "**/chunks/chat-settings-*.js";
          let held = false;
          await page.route(chunk, async (route) => {
            held = true;
            await pending;
            await route.continue();
          });
          await Promise.all([
            page.waitForRequest(chunk),
            page.goto(
              `${app.origin}/?notification=connected#agent/${agent.id}`,
            ),
          ]);
          await page
            .getByRole("status", { name: "Loading Connections", exact: true })
            .waitFor();
          await page
            .getByRole("button", { name: "Close Connections", exact: true })
            .waitFor();
          await audit("pending");
          assert(held, "The Connections chunk must be held before closing");
          await page
            .getByRole("button", { name: "Close Connections", exact: true })
            .click();
          release();
          await openSetting(page, "Connections");
          const dialog = page.locator("#connections-dialog");
          await dialog.waitFor();
          assert(!(await dialog.innerText()).includes("Your agent is ready."));
          await audit("reopened");
          const slack = dialog.getByRole("group", {
            name: "Slack",
            exact: true,
          });
          await slack.getByRole("button", { name: "Slack options" }).click();
          await slack
            .getByText("Choose a Slack channel for new bugs.")
            .waitFor();
          const choice = slack.getByRole("group", {
            name: "Notification choice",
          });
          await choice
            .getByRole("button", { name: "Post in channel", pressed: true })
            .waitFor();
          await choice.getByRole("button", { name: "Mention me" }).click();
          await choice
            .getByRole("button", { name: "Mention me", pressed: true })
            .waitFor();
          await audit("options-open");
          await choice.getByRole("button", { name: "Post in channel" }).click();
          await choice
            .getByRole("button", { name: "Post in channel", pressed: true })
            .waitFor();
          let connectionUrl = "";
          await page.route(
            "**/api/integrations/notifications/slack/start*",
            (route) => {
              connectionUrl = route.request().url();
              return route.fulfill({
                body: "Local check. No external connection started.",
              });
            },
          );
          await page
            .getByRole("button", { name: "Connect Slack", exact: true })
            .click();
          await page.waitForURL(
            "**/api/integrations/notifications/slack/start*",
          );
          assert.equal(
            new URL(connectionUrl).searchParams.get("agentId"),
            null,
          );
        } else {
          await page.route("**/chunks/repairs-*.js", async (route) => {
            await pending;
            await route.abort("internetdisconnected");
          });
          await page.goto(
            `${app.origin}/#${view}/${view === "agent" ? agent.id : finding.id}`,
          );
          const control =
            view === "agent"
              ? page.getByRole("button", {
                  name: "Edit agent settings",
                  exact: true,
                })
              : page.getByRole("button", {
                  name: "More actions",
                  exact: true,
                });
          await control.waitFor();
          await page
            .getByRole("status", {
              name:
                view === "agent" ? "Loading automatic fixes" : "Loading fix",
              exact: true,
            })
            .first()
            .waitFor();
          await audit("pending");
          release();
          await page
            .getByRole("button", { name: "Reload", exact: true })
            .waitFor();
          assert(await control.isVisible());
          await audit("failed");
          if (view === "agent") {
            await control.click();
            await nameAgent(page, "Still editable");
            await page
              .getByRole("button", { name: "Cancel", exact: true })
              .click();
          } else {
            assert(
              await page
                .getByText(finding.expected, { exact: true })
                .isVisible(),
            );
          }
        }
        results.push({ width, colorScheme, view, passed: true });
      } catch (cause) {
        failures.push({ name, error: String(cause) });
      } finally {
        release();
        await context.close();
      }
    }
  }
  // Code that arrives late replaces its placeholder at once. React alone keeps
  // the placeholder up for 300 ms. The best of three tries ignores a busy
  // computer.
  const waits: number[] = [];
  for (let attempt = 0; attempt < 3; attempt++) {
    const page = await browser.newPage();
    let arrived!: () => void;
    const pending = new Promise<void>((resolve) => {
      arrived = resolve;
    });
    await page.route("**/chunks/usage-*.js", async (route) => {
      await pending;
      await route.continue();
    });
    await page.goto(`${app.origin}/#agents`);
    await page.getByText(agent.name, { exact: true }).first().waitFor();
    await page.evaluate(() => {
      location.hash = "usage";
      const watch = window as typeof window & { shownAt?: number };
      new MutationObserver(() => {
        if (document.querySelector(".usage-page")) watch.shownAt ??= Date.now();
      }).observe(document.body, { childList: true, subtree: true });
    });
    await page.getByRole("status", { name: "Loading" }).first().waitFor();
    const response = page.waitForResponse("**/chunks/usage-*.js");
    arrived();
    await (await response).finished();
    const arrivedAt = Date.now();
    await page.locator(".usage-page").waitFor();
    const shownAt = await page.evaluate(
      () => (window as typeof window & { shownAt: number }).shownAt,
    );
    waits.push(shownAt - arrivedAt);
    await page.close();
  }
  results.push({ view: "late code", waits });
  assert(Math.min(...waits) < 150, `Late code took ${waits.join(", ")} ms`);
  await writeFile(
    `${output}/${auditUI ? "ui-results" : "results"}.json`,
    JSON.stringify({ results, failures, uiFindings }, null, 2),
  );
  assert.deepEqual(failures, []);
  if (auditUI)
    process.exitCode = uiFindings.some((report) => report.findings.length)
      ? 1
      : 0;
  console.log(results);
} finally {
  await browser.close();
  await app.close();
  await rm(directory, { recursive: true, force: true });
}
