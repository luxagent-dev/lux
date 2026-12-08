// Failure cases: a bad evidence ID breaks activity storage and stops the run;
// an area name is treated as a URL; an unresolved review stops exploration;
// reports bypass verification; recovery loses limits or repeats a target write.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { Store } from "./sqlite-store.ts";
import { Runner } from "../src/runner.ts";
import { AgentsAPI } from "../src/provider.ts";
import type { PendingAction, ToolResult } from "../src/provider.ts";
import { agentSchema, projectSchema } from "../src/domain.ts";
import type { Finding } from "../src/domain.ts";
import { findingReport } from "../src/finding-report.ts";

class Session extends AgentsAPI {
  results: ToolResult[] = [];
  messages: string[] = [];
  override async latestTurn(_id: string) {
    return null as Awaited<ReturnType<AgentsAPI["latestTurn"]>>;
  }
  override async result(
    _id: string,
    _action: PendingAction,
    result: ToolResult,
  ) {
    this.results.push(result);
  }
  override async cancel(_id: string) {}
  override async message(_id: string, text: string) {
    this.messages.push(text);
  }
}

test("browser exploration recovers bad reports and verifies before completion", async () => {
  const directory = await mkdtemp(join(tmpdir(), "lux-persistent-"));
  let writes = 0;
  const target = createServer((req, res) => {
    if (req.method === "POST") writes++;
    res.setHeader("content-type", "text/html");
    res.end(
      '<button id="save" onclick="document.querySelector("#result").textContent="Saved"">Save</button><p id="result">Changes were lost</p>',
    );
  });
  await new Promise<void>((resolve) => target.listen(0, "127.0.0.1", resolve));
  const origin = `http://127.0.0.1:${(target.address() as { port: number }).port}`;
  const store = new Store(directory),
    api = new Session("test-only"),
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
      task: "Try document operations",
      stopOnFinding: true,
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
  try {
    const result = await execute("browser", {
      action: "navigate",
      url: origin + "/editor/one",
    });
    assert(result.success);
    const evidence = JSON.parse(result.output);
    const report = {
      title: "Editor loses changes",
      severity: "medium",
      surface: "editor",
      expected: "The document keeps saved text",
      actual: "Changes were lost",
      steps: "Open the editor and inspect the saved document",
      evidenceIds: [randomUUID()],
      basis: "The test requires the saved document body",
      assertion: {
        field: "body",
        operator: "contains",
        value: "Saved content",
      },
    };
    assert.equal((await execute("report_finding", report)).success, false);
    assert.equal(store.get("run", run.id).state, "running");
    assert.equal(
      (await execute("browser", { action: "inspect" })).success,
      true,
    );
    const secondPage = await execute("browser", {
      action: "navigate",
      url: origin + "/editor/two",
    });
    assert(secondPage.success);
    const secondEvidence = JSON.parse(secondPage.output);
    await execute("coverage", {
      key: "editor",
      description: "Read the stored document",
      status: "planned",
      evidenceIds: [secondEvidence.id],
    });
    assert.equal(
      (
        await execute("report_finding", {
          ...report,
          evidenceIds: [evidence.id, secondEvidence.id],
        })
      ).success,
      false,
    );
    const saved = await execute("report_finding", {
      ...report,
      evidenceIds: [secondEvidence.id],
    });
    assert(saved.success, saved.success ? "" : saved.error);
    const finding = JSON.parse(saved.output) as Finding;
    assert.equal(finding.status, "candidate");
    assert.equal(finding.surface, origin + "/editor/two");
    assert(finding.assertion);
    assert.equal(store.forRun("coverage", run.id).length, 1);
    assert.notEqual(store.get("run", run.id).completionRequested, true);
    assert.equal(store.get("run", run.id).phase, "verify");
    assert.equal(store.get("run", run.id).sessionId, "explorer");
    const fresh = await execute("browser", {
      action: "navigate",
      url: origin + "/editor/two",
      identity: "independent",
    });
    assert(fresh.success);
    const known = await execute("known_findings", {});
    assert(known.success);
    const verdict = await execute("verdict", {
      decision: "confirmed",
      explanation: "The independent browser displays the wrong saved text",
      actual: "Changes were lost",
      steps: "Open /editor/two with a new identity",
      evidenceIds: [JSON.parse(fresh.output).id],
      knownFindingsRevision: JSON.parse(known.output).revision,
    });
    assert(verdict.success, verdict.success ? "" : verdict.error);
    await runner.step(run.id);
    await runner.step(run.id);
    const final = store.get("run", run.id);
    assert.equal(final.state, "completed");
    assert.equal(final.deadline, run.deadline);
    assert.equal(final.snapshot.agent.maxCostCents, 100);
    assert.equal(writes, 0);
    assert.equal(
      (await findingReport(store, finding.id)).finding.status,
      "confirmed",
    );
    const history = await store.knownFindings(run.id, {});
    assert.equal(history.revision, 1);
    assert.equal(
      history.findings.find((item) => item.id === finding.id)?.status,
      "confirmed",
    );
    await writeFile(
      join(tmpdir(), "lux-persistent-exploration.json"),
      JSON.stringify({
        passed: true,
        run: final.id,
        state: final.state,
        finding: await findingReport(store, finding.id),
        actions: final.actions,
        writes,
        limitsPreserved: true,
      }) + "\n",
    );
  } finally {
    await runner.close();
    store.close();
    target.closeAllConnections();
    await new Promise<void>((resolve) => target.close(() => resolve()));
    await rm(directory, { recursive: true, force: true });
  }
});

test("an unresolved independent review returns to the same explorer", async () => {
  const directory = await mkdtemp(join(tmpdir(), "lux-review-recovery-"));
  const store = new Store(directory),
    api = new Session("test-only"),
    runner = new Runner(store, api);
  const project = store.insert(
    "project",
    projectSchema.parse({ origin: "https://example.test" }),
  );
  const agent = store.insert(
    "agent",
    agentSchema.parse({
      mode: "first",
      maxFindings: 1,
      projectId: project.id,
      task: "Find an issue",
    }),
  );
  let run = await runner.startRun(agent.id);
  const evidence = store.insert("evidence", {
    runId: run.id,
    phase: "explore",
    kind: "http",
    contextId: randomUUID(),
    action: { method: "GET" },
    observation: {
      url: "https://example.test/editor",
      status: 200,
      body: "lost",
    },
  });
  const finding = store.insert("finding", {
    runId: run.id,
    projectId: project.id,
    title: "Uncertain result",
    severity: "medium",
    surface: "https://example.test/editor",
    expected: "saved",
    basis: "Visible save promise",
    actual: "lost",
    steps: "Save and reload",
    evidenceIds: [evidence.id],
    assertion: { field: "body", operator: "contains", value: "saved" },
    status: "candidate",
    fingerprint: "a".repeat(64),
  });
  run = store.update("run", run.id, {
    state: "verifying",
    phase: "verify",
    sessionId: "verifier",
    explorerSessionId: "explorer",
    candidateId: finding.id,
  });
  try {
    await runner.execute(run, {
      type: "function_call",
      call_id: "verdict",
      turn_id: "review",
      name: "verdict",
      arguments: {
        decision: "unresolved",
        explanation: "The result changed on a second attempt",
        evidenceIds: [evidence.id],
      },
    });
    const current = store.get("run", run.id);
    assert.equal(current.state, "running");
    assert.equal(current.phase, "explore");
    assert.equal(current.sessionId, "explorer");
    assert.equal(current.candidateId, undefined);
    assert.equal(current.deadline, run.deadline);
    assert.equal(current.completionRequested, undefined);
    assert.match(api.messages.at(-1)!, /Continue/);
  } finally {
    await runner.close();
    store.close();
    await rm(directory, { recursive: true, force: true });
  }
});
