import assert from "node:assert/strict";
import { chromium } from "playwright";
import {
  mkdtemp,
  mkdir,
  rm,
  writeFile,
  readFile,
  copyFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { build } from "esbuild";
import { join } from "node:path";
import { createLux } from "./local-server.ts";
import { createTarget } from "./target.ts";
import { projectSchema, agentSchema } from "../src/domain.ts";
import { saveTrace, traceStep, spanId } from "../src/traces.ts";

const directory = await mkdtemp(join(tmpdir(), "lux-trace-ui-"));
const target = await createTarget();
const app = await createLux({ directory, port: 0, worker: false });
const browser = await chromium.launch();
const artifacts = "test-results/agent-traces";
await mkdir(artifacts, { recursive: true });
try {
  const project = app.store.insert(
    "project",
    projectSchema.parse({
      name: "Trace target",
      origin: target.origin,
      allowLocal: true,
    }),
  );
  const agent = app.store.insert(
    "agent",
    agentSchema.parse({
      mode: "first",
      projectId: project.id,
      name: "Trace check",
      task: "Check the sign-in page",
    }),
  );
  let run = await app.runner.startRun(agent.id);
  run = app.store.update("run", run.id, {
    state: "running",
    sessionId: "trace-session",
    explorerSessionId: "trace-session",
  });
  app.runner.api.result = async () => {};
  const session = spanId("session:trace-session"),
    turn = spanId("turn:trace-session:trace-turn");
  await saveTrace(
    app.store,
    run,
    traceStep(run, "session:trace-session:idle", {
      spanId: session,
      type: "session",
      name: "Agent session",
      status: "idle",
      timing: "provider",
      startedAt: Date.now() - 4000,
    }),
    {},
  );
  await saveTrace(
    app.store,
    run,
    traceStep(run, "turn:trace-session:trace-turn:completed", {
      spanId: turn,
      parentId: session,
      type: "turn",
      name: "Model turn",
      status: "completed",
      sessionId: "trace-session",
      turnId: "trace-turn",
      timing: "provider",
      startedAt: Date.now() - 3000,
      endedAt: Date.now(),
    }),
    {},
  );
  await saveTrace(
    app.store,
    run,
    traceStep(run, "item:trace-session:message", {
      parentId: turn,
      type: "message",
      name: "Agent message",
      status: "completed",
      timing: "observed",
      preview: "I will check the sign-in page.",
      itemId: "message",
      sessionId: "trace-session",
      turnId: "trace-turn",
    }),
    {
      type: "message",
      role: "assistant",
      content: [
        { type: "output_text", text: "I will check the sign-in page." },
      ],
    },
  );
  await app.runner.execute(run, {
    type: "function_call",
    turn_id: "trace-turn",
    call_id: "page-call",
    name: "browser",
    arguments: {
      action: "navigate",
      url: `${target.origin}/login`,
      identity: "customer",
    },
  });
  await app.runner.execute(run, {
    type: "function_call",
    turn_id: "trace-turn",
    call_id: "failed-call",
    name: "unknown_tool",
    arguments: {},
  });
  await saveTrace(
    app.store,
    run,
    traceStep(run, "item:trace-session:command", {
      parentId: turn,
      type: "tool",
      name: "command execution",
      status: "completed",
      timing: "observed",
      itemId: "command",
    }),
    {
      type: "command_execution",
      command: "python3 read_docs.py",
      cwd: "/workspace",
      status: "completed",
      output:
        "HTTP status: 200\nPage title: Stripe Directory | Stripe Documentation\n",
      exit_code: 0,
      duration_ms: 1039,
    },
  );
  app.store.insert("evidence", {
    runId: run.id,
    phase: run.phase,
    kind: "network",
    contextId: run.id,
    action: { method: "GET", url: "https://app.example.test/api/status" },
    observation: {
      status: 200,
      url: "https://app.example.test/api/status",
      body: JSON.stringify({ status: "ready", user_count: 42 }),
    },
    trace: traceStep(run, "evidence:status", {
      type: "evidence",
      name: "Evidence",
      status: "completed",
      parentId: turn,
      timing: "observed",
    }),
  });
  await saveTrace(
    app.store,
    run,
    traceStep(run, "item:trace-session:external", {
      parentId: turn,
      type: "tool",
      name: "external tool",
      status: "completed",
      timing: "observed",
    }),
    {
      type: "function_call_output",
      output: JSON.stringify({
        kind: "response",
        observation: {},
        data: { opaque: "Saved provider field" },
      }),
    },
  );
  await saveTrace(
    app.store,
    run,
    traceStep(run, "tool:record-result", {
      parentId: turn,
      type: "tool",
      name: "inspect_run",
      status: "completed",
      timing: "measured",
    }),
    {
      result: {
        success: true,
        output: JSON.stringify({
          runId: "record-id-for-details",
          title: "Documentation is available",
          page_count: 3,
        }),
      },
    },
  );
  const instruction = JSON.stringify({
    instruction: "Read the saved findings before testing.",
    knownFindings: {
      findings: [
        {
          id: "context-id-for-details",
          title: "Known navigation issue",
          notes: "x".repeat(600),
        },
      ],
    },
  });
  await saveTrace(
    app.store,
    run,
    traceStep(run, "item:context-message", {
      parentId: turn,
      type: "message",
      name: "User message",
      status: "completed",
      timing: "observed",
      preview: instruction.slice(0, 500),
    }),
    {
      type: "message",
      role: "user",
      content: [{ type: "input_text", text: instruction }],
    },
  );
  const page = await browser.newPage();
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.goto(`${app.origin}/#run/${run.id}`);
  await page.getByRole("tab", { name: "Activity", exact: true }).click();
  await page.getByRole("tab", { name: "Trace", exact: true }).click();
  await page.getByRole("button", { name: /Agent message/ }).click();
  await page
    .getByRole("region", { name: "Trace details" })
    .getByText("I will check the sign-in page.", { exact: true })
    .waitFor();
  for (const width of [1440, 390]) {
    await page.setViewportSize({ width, height: 900 });
    const exportControl = page.getByRole("link", {
      name: "Export trace",
      exact: true,
    });
    assert.equal(await exportControl.locator("svg").count(), 1);
    assert.equal(await exportControl.innerText(), "");
    await exportControl.hover();
    await page
      .locator(".kumo-tooltip-popup")
      .filter({ hasText: "Export trace" })
      .waitFor();
    await page.mouse.move(0, 0);
    const inspector = page.getByRole("region", { name: "Trace details" });
    await page.getByRole("button", { name: /^Agent message/ }).click();
    await inspector
      .getByText("I will check the sign-in page.", { exact: true })
      .waitFor();
    const detailsControl = inspector.getByRole("button", {
      name: "Details",
      exact: true,
    });
    assert.equal(await detailsControl.innerText(), "Details");
    await detailsControl.focus();
    assert(
      await detailsControl.evaluate(
        (element) => element === document.activeElement,
      ),
    );
    assert.equal(
      await inspector.getByText("Completed", { exact: true }).count(),
      0,
    );
    assert.equal(
      await inspector.evaluate((el) => getComputedStyle(el).borderTopWidth),
      "0px",
    );
    assert(
      await page.locator(".trace-steps").getByLabel("Search trace").isVisible(),
    );
    assert.equal(
      await inspector
        .locator(".trace-inspector-heading")
        .getByRole("button", { name: "Details", exact: true })
        .count(),
      1,
    );
    await page.screenshot({
      path: `${artifacts}/trace-message-${width}.png`,
      fullPage: true,
    });
    const context = page.getByRole("button", { name: /^User message/ });
    await context.click();
    await inspector
      .getByText("Read the saved findings before testing.", { exact: true })
      .waitFor();
    assert(!(await context.innerText()).includes("knownFindings"));
    assert.equal(
      await inspector.getByText(/context-id-for-details/).count(),
      0,
    );
    await inspector
      .getByRole("button", { name: "Details", exact: true })
      .click();
    await inspector.getByText(/context-id-for-details/).waitFor();
    await page.getByRole("button", { name: /^Call external tool/ }).click();
    await inspector
      .getByRole("heading", { name: "Tool result", exact: true })
      .waitFor();
    await inspector.getByText("Completed", { exact: true }).waitFor();
    assert.equal(await inspector.locator("pre:visible").count(), 0);
    await inspector
      .getByRole("button", { name: "Details", exact: true })
      .click();
    await inspector.getByText(/Saved provider field/).waitFor();
    await page.getByRole("button", { name: /^Read run evidence/ }).click();
    await inspector
      .getByText("Documentation is available", { exact: true })
      .waitFor();
    assert.equal(
      await inspector
        .getByText("record-id-for-details", { exact: true })
        .count(),
      0,
    );
    await inspector
      .getByRole("button", { name: "Details", exact: true })
      .click();
    await inspector.getByText(/record-id-for-details/).waitFor();
    await page.getByRole("button", { name: /^Run command/ }).click();
    await inspector.getByText(/Page title: Stripe Directory/).waitFor();
    assert.equal(await inspector.locator("pre:visible").count(), 0);
    assert(
      await inspector.getByText("Exit code 0", { exact: true }).isVisible(),
    );
    assert(await inspector.getByText(/1.0 s/).isVisible());
    await inspector
      .getByRole("button", { name: "Details", exact: true })
      .click();
    await inspector.getByText(/python3 read_docs.py/).waitFor();
    assert((await inspector.locator("pre:visible").count()) > 0);
    await page.getByRole("button", { name: /^GET/ }).last().click();
    await inspector.getByText("ready", { exact: true }).waitFor();
    assert(await inspector.getByText("42", { exact: true }).isVisible());
    assert.equal(await inspector.locator("pre:visible").count(), 0);
    await page.getByRole("button", { name: /Call unknown tool/ }).click();
    await page
      .getByRole("region", { name: "Trace details" })
      .getByText("Unknown tool.", { exact: true })
      .waitFor();
    await inspector
      .getByRole("button", { name: "Details", exact: true })
      .click();
    assert(
      await page
        .getByRole("region", { name: "Trace details" })
        .getByText(/Measured by Lux/)
        .isVisible(),
    );
    await page
      .getByRole("button", { name: "Failed steps", exact: true })
      .click();
    assert.equal(await page.locator(".trace-step-button").count(), 1);
    await page.getByRole("button", { name: "All steps", exact: true }).click();
    await page.getByLabel("Search trace").fill("Agent message");
    assert.equal(await page.locator(".trace-step-button").count(), 1);
    await page.getByLabel("Search trace").fill("");
    await page.getByRole("button", { name: /^Open page/ }).click();
    await page
      .getByRole("region", { name: "Trace details" })
      .getByText("Page recorded", { exact: true })
      .waitFor();
    assert.match(
      await inspector.locator(".trace-prose").innerText(),
      /Email\n+Password\n+Sign in/,
    );
    const targetLink = inspector.getByRole("link", {
      name: `${new URL(target.origin).host}/login`,
      exact: true,
    });
    assert.equal(
      await targetLink.getAttribute("href"),
      `${target.origin}/login`,
    );
    const outcomeStyle = await inspector
      .locator(".trace-outcome")
      .evaluate((el) => ({
        size: getComputedStyle(el).fontSize,
        weight: getComputedStyle(el).fontWeight,
      }));
    assert.deepEqual(outcomeStyle, { size: "12px", weight: "400" });
    assert.equal(
      await inspector
        .getByText("Linked evidence and provider records", { exact: true })
        .count(),
      0,
    );
    await page.screenshot({
      path: `${artifacts}/trace-open-page-${width}.png`,
      fullPage: true,
    });
    await inspector
      .getByRole("button", { name: "Details", exact: true })
      .click();
    const linked = page
      .getByRole("region", { name: "Trace details" })
      .getByRole("button", { name: /GET|Open page/ });
    assert((await linked.count()) >= 1);
    await linked.first().click();
    await inspector.getByText("HTTP 200 · OK", { exact: true }).waitFor();
    await page
      .getByRole("region", { name: "Trace details" })
      .getByRole("button", { name: "Details", exact: true })
      .waitFor();
    assert(
      (await inspector.locator(".trace-prose").allTextContents()).every(
        (text) => !/<(?:!doctype|html)/i.test(text),
      ),
    );
    assert(
      await page.evaluate(
        () => document.documentElement.scrollWidth <= innerWidth,
      ),
    );
    await page.screenshot({
      path: `${artifacts}/trace-${width}.png`,
      fullPage: true,
    });
  }
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.getByRole("button", { name: /^Run command/ }).click();
  await page
    .getByRole("region", { name: "Trace details" })
    .getByText(/Page title: Stripe Directory/)
    .waitFor();
  await page.screenshot({
    path: `${artifacts}/trace-action-result.png`,
    fullPage: true,
  });
  app.store.update("run", run.id, {
    state: "completed",
    stopReason: "Agent finished task",
  });
  const touch = await browser.newPage({
    viewport: { width: 390, height: 844 },
    hasTouch: true,
    isMobile: true,
  });
  await touch.goto(`${app.origin}/#run/${run.id}`);
  await touch.getByRole("tab", { name: "Activity", exact: true }).click();
  await touch.getByRole("tab", { name: "Trace", exact: true }).tap();
  const touchExport = touch.getByRole("link", {
    name: "Export trace",
    exact: true,
  });
  await touchExport.locator(".trace-touch-label").waitFor({ state: "visible" });
  const touchDetails = touch
    .getByRole("region", { name: "Trace details" })
    .getByRole("button", { name: "Details", exact: true });
  await touchDetails.waitFor({ state: "visible" });
  assert(await touchDetails.isVisible());
  await touchDetails.tap();
  await touch.locator(".trace-inspector pre").first().waitFor();
  await touchDetails.tap();
  const downloading = touch.waitForEvent("download");
  await touchExport.tap();
  const downloaded = await downloading;
  await downloaded.saveAs(`${artifacts}/touch-export.json`);
  assert(
    JSON.parse(await readFile(`${artifacts}/touch-export.json`, "utf8"))
      .resourceSpans.length,
  );
  await touch.screenshot({
    path: `${artifacts}/trace-touch.png`,
    fullPage: true,
  });
  await touch.close();
  const detail = await (
    await page.request.get(`${app.origin}/api/runs/${run.id}`)
  ).json();
  const previewJSON = (value: unknown) =>
    JSON.stringify(value).replaceAll(
      target.origin,
      "https://docs.example.test",
    );
  await writeFile(`${artifacts}/detail.json`, previewJSON(detail));
  await mkdir(`${artifacts}/evidence`, { recursive: true });
  for (const row of detail.evidence) {
    await writeFile(
      `${artifacts}/evidence/${row.id}.json`,
      previewJSON(
        await (
          await page.request.get(`${app.origin}/api/evidence/${row.id}`)
        ).json(),
      ),
    );
  }
  const exported = await (
    await page.request.get(`${app.origin}/api/runs/${run.id}/trace`)
  ).json();
  assert(exported.resourceSpans[0].scopeSpans[0].spans.length >= 6);
  assert.deepEqual(errors, []);
  await writeFile(
    `${artifacts}/receipt.json`,
    JSON.stringify(
      {
        command: "node test/traces-browser.ts",
        runId: run.id,
        targetRequests: target.requests,
        checks: [
          "Real browser action and network evidence",
          "Message, input, result, duration",
          "Command output before raw data",
          "Saved JSON fields in readable values",
          "Details closed after selecting another step",
          "Failed step filter",
          "Search",
          "Linked evidence",
          "Page labels on separate lines",
          "Compact URL with full link address",
          "Secondary result status",
          "Linked records under Details",
          "Compact message without a status card",
          "Search beside the step list",
          "Details in the selected-step heading",
          "Nucleo action icons with hover and focus tooltips",
          "Visible touch labels and working touch export",
          "Desktop and mobile",
          "OTLP download",
          "No browser errors",
        ],
        trace: exported,
      },
      null,
      2,
    ),
  );
  await copyFile("web/style.css", `${artifacts}/style.css`);
  await copyFile("web/workspace.css", `${artifacts}/workspace.css`);
  await copyFile("web/finding-marks.css", `${artifacts}/finding-marks.css`);
  await mkdir(`${artifacts}/dialog`, { recursive: true });
  await copyFile("web/dialog/dialog.css", `${artifacts}/dialog/dialog.css`);
  await copyFile("dist/web/kumo.css", `${artifacts}/kumo.css`);
  await copyFile("public/logo.png", `${artifacts}/logo.png`);
  await writeFile(
    `${artifacts}/index.html`,
    (await readFile("web/index.html", "utf8"))
      .replace("Lux · Agents", "Lux · Trace preview")
      .replace("/style.css", `/style.css?v=${run.id}`)
      .replace("/workspace.css", `/workspace.css?v=${run.id}`)
      .replace("/app.js", `/preview.js?v=${run.id}`),
  );
  await mkdir(`${artifacts}/api/runs/${run.id}`, { recursive: true });
  await writeFile(
    `${artifacts}/api/runs/${run.id}/trace`,
    previewJSON(exported),
  );
  await build({
    entryPoints: ["test/trace-preview.tsx"],
    outfile: `${artifacts}/preview.js`,
    bundle: true,
    format: "esm",
    platform: "browser",
    target: "es2023",
    minify: true,
    define: { "process.env.NODE_ENV": '"production"' },
  });
  console.log(
    "Trace browser checks passed. Receipt: test-results/agent-traces/receipt.json",
  );
} finally {
  await browser.close();
  await app.close();
  await target.close();
  await rm(directory, { recursive: true, force: true });
}
