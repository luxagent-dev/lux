import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium } from "playwright";
import { createLux } from "./local-server.ts";
import { createTarget } from "./target.ts";
import { agentSchema, projectSchema } from "../src/domain.ts";
import { toolActivity } from "../src/activity.ts";
import { checkPage } from "./ui-audit.ts";

// Real browser actions, saved evidence, API reads, and rendered activity; no model calls.
const directory = await mkdtemp(join(tmpdir(), "lux-activity-"));
const output = "test-results/activity";
await mkdir(output, { recursive: true });
const target = await createTarget();
const app = await createLux({ directory, worker: false, port: 0 });
const browser = await chromium.launch();
const reports: unknown[] = [];
try {
  const project = app.store.insert(
    "project",
    projectSchema.parse({
      name: "Accounts",
      origin: target.origin,
      allowLocal: true,
    }),
  );
  const agent = app.store.insert(
    "agent",
    agentSchema.parse({
      mode: "first",
      projectId: project.id,
      rules: [{ path: "/login", methods: ["GET"] }],
    }),
  );
  const started = await app.runner.startRun(agent.id);
  const run = app.store.update("run", started.id, { state: "running" });
  const record = async (
    args: Parameters<typeof app.runner.executor.browserAction>[1],
  ) => {
    const evidence = await app.runner.executor.browserAction(run, args);
    const event = toolActivity(run, "browser", {
      success: true,
      output: JSON.stringify(evidence),
    });
    app.store.insert("event", event);
    return { evidence, event };
  };
  const navigate = await record({
    identity: "test",
    action: "navigate",
    url: "/login",
  });
  assert.equal(navigate.event.message, "Opened /login");
  const fill = await record({
    identity: "test",
    action: "fill",
    selector: "#password",
    value: "private-password",
  });
  assert.equal(fill.event.message, "Filled “Password”");
  assert(!JSON.stringify(fill.event).includes("private-password"));
  const clicked = await record({
    identity: "test",
    action: "click",
    selector: "button",
  });
  assert.equal(clicked.event.message, "Clicked “Sign in”");
  assert.equal(clicked.event.details?.description, undefined);
  const { page: targetPage } = await app.runner.executor.page(run, "test");
  await targetPage.evaluate(() => {
    const button = document.createElement("button");
    button.id = "continue";
    button.innerHTML = "Continue<span data-private>hidden-account</span>";
    button.onclick = () => button.remove();
    document.body.append(button);
    const unnamed = document.createElement("button");
    unnamed.id = "unnamed";
    document.body.append(unnamed);
  });
  const removed = await record({
    identity: "test",
    action: "click",
    selector: "#continue",
  });
  assert.equal(removed.event.message, "Clicked “Continue”");
  assert(!JSON.stringify(removed.event).includes("hidden-account"));
  const unnamed = await record({
    identity: "test",
    action: "click",
    selector: "#unnamed",
  });
  assert.equal(unnamed.event.message, "Clicked a control on /login");
  // Old events must be readable too, including events whose evidence has expired.
  app.store.insert("event", {
    runId: run.id,
    message: "Browser action (click) /login recorded.",
    details: {
      tool: "browser",
      phase: "explore",
      outcome: "recorded",
      evidenceIds: [clicked.evidence.id],
      description:
        "An action was recorded. This does not mean the test passed. Open the evidence to inspect the request, result, and any contract check.",
    },
  });
  app.store.insert("event", {
    runId: run.id,
    message: "Browser action (inspect) /expired recorded.",
    details: {
      tool: "browser",
      phase: "explore",
      outcome: "recorded",
      evidenceIds: [],
    },
  });
  app.store.update("run", run.id, { state: "completed" });
  const data = await (await fetch(`${app.origin}/api/runs/${run.id}`)).json();
  assert(!JSON.stringify(data.events).includes("An action was recorded"));
  assert(!JSON.stringify(data.events).includes("Browser action ("));
  assert(
    data.events.some(
      (event: { message: string }) => event.message === "Inspected /expired",
    ),
  );
  assert.equal(
    data.evidence.find(
      (item: { id: string }) => item.id === clicked.evidence.id,
    ).observation.targetLabel,
    "Sign in",
  );
  const exported = await (
    await fetch(`${app.origin}/api/runs/${run.id}/export`)
  ).json();
  assert.deepEqual(exported.events, data.events);
  const feed = await (
    await fetch(`${app.origin}/api/findings/search`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: app.origin,
        "X-Lux-Csrf": (await (await fetch(`${app.origin}/api/state`)).json())
          .csrf,
      },
      body: JSON.stringify({ actionableOnly: true, page: 1, pageSize: 20 }),
    })
  ).json();
  assert.deepEqual(
    feed.items,
    [],
    "Browser actions must never become suggested fixes",
  );
  const policy = JSON.parse(await readFile("ui-policy.json", "utf8"));
  for (const width of [390, 1440])
    for (const colorScheme of ["dark", "light"] as const) {
      const page = await browser.newPage({
        viewport: { width, height: 960 },
        colorScheme,
      });
      await page.goto(`${app.origin}/#run/${run.id}`);
      assert.equal(
        await page.locator("html").getAttribute("data-mode"),
        "dark",
      );
      await page.getByRole("tab", { name: "Activity", exact: true }).click();
      await page
        .getByRole("button", { name: /browser and network actions/ })
        .click();
      const entry = page
        .locator(".event")
        .filter({ hasText: "Clicked “Sign in”" })
        .first();
      await entry.waitFor();
      reports.push({
        width,
        systemColorScheme: colorScheme,
        theme: "dark",
        state: "collapsed-evidence",
        ...(await checkPage(page, policy)),
      });
      const evidenceButton = entry.getByRole("button", {
        name: "View evidence",
        exact: true,
      });
      await evidenceButton.focus();
      await page.keyboard.press("Enter");
      await entry.locator(".evidence-list").first().waitFor();
      await entry.locator(".evidence-list").getByRole("button").first().click();
      await entry
        .locator(".trace-detail")
        .getByRole("button", { name: "Technical details", exact: true })
        .waitFor();
      assert(!(await page.locator(".feed").innerText()).includes("recorded"));
      assert.equal(
        await page
          .getByText("An action was recorded", { exact: false })
          .count(),
        0,
      );
      assert.equal(
        await page.getByText("private-password", { exact: false }).count(),
        0,
      );
      reports.push({
        width,
        systemColorScheme: colorScheme,
        theme: "dark",
        state: "expanded-evidence",
        ...(await checkPage(page, policy)),
      });
      await page.screenshot({
        path: `${output}/${width}-${colorScheme}.png`,
        fullPage: true,
      });
      await page.close();
    }
  await writeFile(
    `${output}/receipt.json`,
    JSON.stringify(
      {
        command: "node test/activity-browser.ts",
        expected:
          "Concrete browser actions, no generic disclaimer, attached evidence opens",
        events: data.events,
        reports,
      },
      null,
      2,
    ),
  );
  assert(
    reports.every((report: any) => report.findings.length === 0),
    "Inspect test-results/activity/receipt.json for UI findings",
  );
} finally {
  await browser.close();
  await app.close();
  await target.close();
  await rm(directory, { recursive: true, force: true });
}
