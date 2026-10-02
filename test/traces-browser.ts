import assert from "node:assert/strict";
import { chromium } from "playwright";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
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
    traceStep(run, "session:trace-session:running", {
      spanId: session,
      type: "session",
      name: "Agent session",
      status: "running",
      timing: "provider",
      startedAt: Date.now() - 4000,
    }),
    {},
  );
  await saveTrace(
    app.store,
    run,
    traceStep(run, "turn:trace-session:trace-turn:waiting", {
      spanId: turn,
      parentId: session,
      type: "turn",
      name: "Model turn",
      status: "waiting",
      sessionId: "trace-session",
      turnId: "trace-turn",
      timing: "provider",
      startedAt: Date.now() - 3000,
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
  const page = await browser.newPage();
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.goto(`${app.origin}/#run/${run.id}`);
  await page.getByRole("tab", { name: "Trace", exact: true }).click();
  await page.getByRole("button", { name: /Agent message/ }).click();
  await page
    .getByRole("region", { name: "Trace details" })
    .getByText("I will check the sign-in page.", { exact: true })
    .waitFor();
  for (const width of [1440, 390]) {
    await page.setViewportSize({ width, height: 900 });
    await page.getByRole("button", { name: /unknown_tool/ }).click();
    await page
      .getByRole("region", { name: "Trace details" })
      .getByText("Failed", { exact: true })
      .waitFor();
    assert(
      await page
        .getByRole("region", { name: "Trace details" })
        .getByText(/Duration/)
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
    await page.getByRole("button", { name: /^browser / }).click();
    await page
      .getByRole("region", { name: "Trace details" })
      .getByText("Completed", { exact: true })
      .waitFor();
    const linked = page
      .getByRole("region", { name: "Trace details" })
      .getByRole("button", { name: /Evidence/ });
    assert((await linked.count()) >= 1);
    await linked.first().click();
    await page
      .getByRole("region", { name: "Trace details" })
      .getByText("Result", { exact: true })
      .waitFor();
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
          "Failed step filter",
          "Search",
          "Linked evidence",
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
  console.log(
    "Trace browser checks passed. Receipt: test-results/agent-traces/receipt.json",
  );
} finally {
  await browser.close();
  await app.close();
  await target.close();
  await rm(directory, { recursive: true, force: true });
}
