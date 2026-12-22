// Failure cases: initial loading is mistaken for failure; screenshots reach only
// storage; image redaction corrupts bytes; an old report bypasses verification;
// a verifier confirms old evidence or a different page; a real defect is lost.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { randomUUID } from "node:crypto";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import OpenAI from "openai";
import { Store } from "./sqlite-store.ts";
import { Runner } from "../src/runner.ts";
import { AgentsAPI } from "../src/provider.ts";
import type { PendingAction, ToolResult } from "../src/provider.ts";
import { agentSchema, projectSchema } from "../src/domain.ts";
import { screenshotSchema, redactToolResult } from "../src/finding-report.ts";

test("browser evidence reaches the provider and reports require fresh verification", async () => {
  const directory = await mkdtemp(join(tmpdir(), "lux-browser-verification-"));
  const target = createServer((req, res) => {
    res.setHeader("content-type", "text/html");
    res.end(
      req.url === "/defect"
        ? '<h1>Document</h1><p id="result">Lost content</p>'
        : '<h1>Document</h1><div contenteditable="true" aria-label="Document editor">Saved document content</div><input value="private-input"><div data-private>private-section</div><p id="state">Loading</p><script>setTimeout(()=>{document.querySelector("#state").textContent="Ready"},300)</script>',
    );
  });
  await new Promise<void>((done) => target.listen(0, "127.0.0.1", done));
  const origin = `http://127.0.0.1:${(target.address() as { port: number }).port}`;
  const sent: Record<string, any>[] = [];
  class Session extends AgentsAPI {
    results: ToolResult[] = [];
    constructor() {
      super("test-only");
      this.client = new OpenAI({
        apiKey: "test-only",
        fetch: async (_url, options) => {
          sent.push(JSON.parse(String(options?.body)));
          return Response.json({});
        },
      });
    }
    override async latestTurn() {
      return null;
    }
    override async cancel() {}
    override async result(
      id: string,
      action: PendingAction,
      result: ToolResult,
    ) {
      this.results.push(result);
      return super.result(id, action, result);
    }
  }
  const store = new Store(directory),
    api = new Session(),
    runner = new Runner(store, api);
  const project = store.insert(
    "project",
    projectSchema.parse({ origin, allowLocal: true }),
  );
  const agent = store.insert(
    "agent",
    agentSchema.parse({
      mode: "first",
      maxFindings: 1,
      projectId: project.id,
      task: "Find a real document defect",
      maxActions: 50,
      maxMinutes: 3,
      maxCostCents: 100,
    }),
  );
  let run = await runner.startRun(agent.id);
  run = store.update("run", run.id, {
    state: "running",
    sessionId: "explorer",
    explorerSessionId: "explorer",
  });
  const execute = async (name: string, args: unknown) => {
    await runner.execute(store.get("run", run.id), {
      type: "function_call",
      call_id: randomUUID(),
      turn_id: "turn",
      name,
      arguments: args,
    });
    return api.results.at(-1)!;
  };
  const observation = async (args: Record<string, unknown>) => {
    const result = await execute("browser", args);
    assert(result.success, result.success ? "" : result.error);
    return JSON.parse(result.output);
  };
  try {
    await observation({ action: "navigate", url: origin + "/healthy" });
    const ready = await observation({
      action: "wait",
      selector: '#state:text-is("Ready")',
      timeoutMs: 10000,
    });
    // On a slow machine the first page read can already say Ready, and the
    // agent is then told the text is unchanged. The saved evidence is complete.
    const waited = String(store.get("evidence", ready.id).observation.body);
    assert.match(waited, /Ready/);
    assert.doesNotMatch(waited, /Loading/);
    const timedOut = await execute("browser", {
      action: "wait",
      selector: "#missing",
      timeoutMs: 50,
    });
    assert.equal(timedOut.success, false);
    assert.equal(store.get("run", run.id).state, "running");
    const shot = await observation({ action: "screenshot" });
    const imageResult = api.results.at(-1)!;
    const imageEvents = sent.at(-1)!.events;
    assert.equal(typeof imageEvents[1].output, "string");
    const output = imageEvents[0].input[0].content;
    assert(
      Array.isArray(output),
      "The provider must receive image message content, not a screenshot marker",
    );
    const image = output.find((part: any) => part.type === "input_image");
    assert.match(image.image_url, /^data:image\/jpeg;base64,\/9j\//);
    assert.equal(shot.observation.screenshot, undefined);
    assert.equal(shot.observation.hasScreenshot, true);
    assert.deepEqual(
      redactToolResult(imageResult, ["/9j/"]),
      imageResult,
      "Image bytes must survive text redaction",
    );
    const stored = store.get("evidence", shot.id);
    const screenshot = screenshotSchema.parse(stored.observation.screenshot);
    assert(
      !JSON.stringify(imageResult).includes(screenshot.data),
      "Durable tool results must contain only private image references",
    );
    assert.equal(image.image_url, `data:image/jpeg;base64,${screenshot.data}`);
    const recalled = await execute("inspect_run", { evidenceIds: [shot.id] });
    assert(recalled.success);
    assert(Array.isArray(sent.at(-1)!.events[0].input[0].content));
    const report = {
      title: "Document lost content",
      severity: "high",
      surface: origin + "/defect",
      expected: "Saved content remains",
      actual: "Lost content",
      basis: "The test requires saved content",
      steps: "Open the document",
      evidenceIds: [ready.id],
    };
    assert.equal((await execute("report_finding", report)).success, false);
    assert.equal(store.forRun("finding", run.id).length, 0);
    const failure = await observation({
      action: "navigate",
      url: origin + "/defect",
    });
    await execute("coverage", {
      key: "document",
      description: "Read saved document",
      status: "planned",
      evidenceIds: [failure.id],
    });
    const proposed = await execute("report_finding", {
      ...report,
      evidenceIds: [failure.id],
      assertion: {
        field: "body",
        operator: "contains",
        value: "Saved content",
      },
    });
    assert(proposed.success, proposed.success ? "" : proposed.error);
    const finding = JSON.parse(proposed.output);
    assert.equal(finding.status, "candidate");
    assert.equal(store.get("run", run.id).phase, "verify");
    assert.notEqual(store.get("run", run.id).completionRequested, true);
    assert.equal(store.get("run", run.id).sessionId, "explorer");
    assert.equal(store.get("run", run.id).verifierSessionIds.length, 0);
    const history = await execute("known_findings", {});
    assert(history.success);
    const verdict = {
      decision: "confirmed",
      explanation: "A separate browser repeats the failure",
      actual: "Lost content remains after reloading",
      steps: "Open /defect with a new browser identity",
      knownFindingsRevision: JSON.parse(history.output).revision,
      evidenceIds: [failure.id],
    };
    assert.equal(
      (await execute("verdict", verdict)).success,
      false,
      "Old evidence must not confirm a defect",
    );
    const fresh = await observation({
      action: "navigate",
      url: origin + "/defect",
      identity: "independent",
    });
    const confirmed = await execute("verdict", {
      ...verdict,
      evidenceIds: [fresh.id],
    });
    assert(confirmed.success, confirmed.success ? "" : confirmed.error);
    assert.equal(store.get("finding", finding.id).status, "confirmed");
    await runner.step(run.id);
    await runner.step(run.id);
    assert.equal(store.get("run", run.id).state, "completed");
    await mkdir("test-results/browser-verification", { recursive: true });
    await writeFile(
      "test-results/browser-verification/masked-editor.jpg",
      Buffer.from(screenshot.data, "base64"),
    );
    await writeFile(
      "test-results/browser-verification/acceptance.json",
      JSON.stringify(
        {
          passed: true,
          runId: run.id,
          waitedForReady: true,
          timeoutRecovered: true,
          imageDelivered: true,
          imageRecalled: true,
          unverifiedReportBlocked: true,
          oldEvidenceRejected: true,
          confirmedFinding: store.get("finding", finding.id),
          limitsPreserved: store.get("run", run.id).deadline === run.deadline,
        },
        null,
        2,
      ),
    );
  } finally {
    await runner.close();
    store.close();
    target.closeAllConnections();
    await new Promise<void>((done) => target.close(() => done()));
    await rm(directory, { recursive: true, force: true });
  }
});
