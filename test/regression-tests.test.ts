import { test } from "node:test";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtemp, rm, mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium } from "playwright";
import { createLux } from "./local-server.ts";
import { agentSchema, projectSchema } from "../src/domain.ts";
import type { Finding, Run } from "../src/domain.ts";
import { AgentsAPI } from "../src/provider.ts";

// Risks: unverified or unsafe procedures, changed assertions, cross-account access,
// duplicate saves/runs, stale identities, lost evidence, blocked work marked passed,
// unbounded schedules, and replay that creates a model session.
class NoModel extends AgentsAPI {
  override async create(): Promise<never> {
    throw new Error("Regression replay must not create a model session.");
  }
}

test("saved web regression: confirm, save, fail, fix, pass, recur, block and retain evidence", async () => {
  await promisify(execFile)(process.execPath, [
    new URL("../scripts/build-web.mjs", import.meta.url).pathname,
  ]);
  const directory = await mkdtemp(join(tmpdir(), "lux-regression-"));
  let mode: "broken" | "fixed" | "blocked" = "broken";
  const cookies: (string | undefined)[] = [];
  const target = createServer((req, res) => {
    cookies.push(req.headers.cookie);
    res.writeHead(mode === "blocked" ? 503 : 200, {
      "content-type": "text/html",
      "set-cookie": "visit=yes; Path=/",
    });
    res.end(
      `<html><body>${mode === "fixed" ? "Account access denied" : mode === "blocked" ? "Service unavailable" : "Private account"}</body></html>`,
    );
  });
  await new Promise<void>((r) => target.listen(0, "127.0.0.1", r));
  const targetOrigin = `http://127.0.0.1:${(target.address() as { port: number }).port}`;
  const app = await createLux({ directory, port: 0, worker: false });
  app.runner.api = new NoModel();
  const browser = await chromium.launch();
  const page = await browser.newPage({
    viewport: { width: 1280, height: 900 },
  });
  const browserErrors: string[] = [];
  page.on("pageerror", (error) => browserErrors.push(error.message));
  const initial = await (await fetch(app.origin + "/api/state")).json();
  const receipts: unknown[] = [];
  async function api(
    path: string,
    method = "GET",
    data?: unknown,
    expected = 200,
  ) {
    const response = await fetch(app.origin + "/api" + path, {
      method,
      headers: {
        "content-type": "application/json",
        "x-lux-csrf": initial.csrf,
      },
      body: data === undefined ? undefined : JSON.stringify(data),
    });
    const result = await response.json();
    assert.equal(response.status, expected, JSON.stringify(result));
    return result;
  }
  async function finish(run: Run) {
    for (let i = 0; i < 12; i++) {
      try {
        await app.runner.step(run.id);
      } catch (error) {
        app.store.update("run", run.id, {
          state: "blocked",
          error:
            error instanceof Error ? error.message : "Worker operation failed",
        });
      }
      const current = app.store.get("run", run.id);
      if (["completed", "blocked", "failed", "stopped"].includes(current.state))
        return current;
    }
    throw new Error("Replay did not finish within 12 steps.");
  }
  try {
    const project = await api(
      "/projects",
      "POST",
      {
        name: "Disposable account app",
        origin: targetOrigin,
        allowLocal: true,
      },
      201,
    );
    const agent = await api(
      "/agents",
      "POST",
      agentSchema.parse({
        projectId: project.id,
        name: "Find access defect",
        task: "The account page must deny anonymous access.",
        rules: [{ path: "/account", methods: ["GET"] }],
        maxActions: 40,
        maxMinutes: 2,
      }),
      201,
    );
    let source = await app.runner.startRun(agent.id);
    source = app.store.update("run", source.id, { state: "running" });
    const first = await app.runner.executor.browserAction(source, {
      identity: "explorer",
      action: "navigate",
      url: targetOrigin + "/account",
    });
    await app.runner.tool(source, "coverage", {
      key: "account",
      description: "Anonymous account access",
      status: "planned",
      evidenceIds: [first.id],
    });
    const candidate = (await app.runner.tool(source, "candidate", {
      title: "Anonymous user can read private account",
      severity: "high",
      surface: "/account",
      expected: "Account access denied",
      basis: agent.task,
      actual: "Private account is visible",
      steps: "Open /account without signing in",
      evidenceIds: [first.id],
      assertion: {
        field: "body",
        operator: "contains",
        value: "Account access denied",
      },
    })) as Finding;
    await api(`/findings/${candidate.id}/regression`, "POST", {}, 409);
    source = app.store.update("run", source.id, {
      phase: "verify",
      state: "verifying",
    });
    const verified = await app.runner.executor.browserAction(source, {
      identity: "verifier",
      action: "navigate",
      url: targetOrigin + "/account",
    });
    assert.notEqual(first.contextId, verified.contextId);
    const known = (await app.runner.tool(source, "known_findings", {
      surface: "/account",
    })) as { revision: number };
    await app.runner.tool(source, "verdict", {
      decision: "confirmed",
      explanation:
        "A separate anonymous browser also shows private account data.",
      actual: "Private account is visible",
      steps: "Open /account without signing in",
      evidenceIds: [verified.id],
      knownFindingsRevision: known.revision,
    });
    app.store.update("run", source.id, { completionRequested: true });
    await finish(app.store.get("run", source.id));
    await page.goto(`${app.origin}/#finding/${candidate.id}`);
    await page
      .getByRole("button", { name: "Save as regression test", exact: true })
      .click();
    await page.waitForURL("**/#agent/*");
    const saved = app.store.list("agent").find((a) => a.regression)!;
    assert(saved.regression);
    assert.equal(saved.intervalMinutes, 0);
    assert.equal(
      (await api(`/findings/${candidate.id}/regression`, "POST", {}, 201)).id,
      saved.id,
    );
    assert.equal(app.store.list("agent").filter((a) => a.regression).length, 1);
    await api(
      `/agents/${saved.id}`,
      "PUT",
      {
        ...saved,
        task: "Changed assertion scope",
        rules: [{ path: "/*", methods: ["GET", "POST"] }],
      },
      409,
    );
    const readiness = await api(`/agents/${saved.id}/preflight`, "POST", {});
    assert.equal(readiness.ready, true, JSON.stringify(readiness));
    async function runTest(expected: string, scheduled = false) {
      const run = scheduled
        ? await app.runner.startRun(saved.id, true)
        : await api(`/agents/${saved.id}/runs`, "POST", {}, 201);
      await finish(run);
      const detail = await api(`/regressions/${saved.id}`);
      const attempt = detail.runs.find((r: { id: string }) => r.id === run.id);
      assert.equal(attempt.result, expected, JSON.stringify(attempt));
      const exported = await api(`/runs/${run.id}/export`);
      assert(
        expected === "blocked"
          ? exported.events.length > 0
          : exported.evidence.length > 0,
      );
      receipts.push({ expected, attempt, evidence: exported.evidence });
      return run;
    }
    await runTest("failed");
    mode = "fixed";
    await runTest("passed");
    await page.goto(`${app.origin}/#agent/${saved.id}`);
    await page.reload();
    await page.getByText("Passed", { exact: true }).first().waitFor();
    await page
      .getByRole("button", { name: "Edit test settings", exact: true })
      .click();
    await page
      .getByLabel("Test name", { exact: true })
      .fill("Account regression");
    await page.getByRole("button", { name: "Save test", exact: true }).click();
    await page
      .getByRole("heading", { name: "Account regression", exact: true })
      .waitFor();
    // The saved procedure remains usable after source evidence expires.
    app.store.db
      .prepare(
        "DELETE FROM records WHERE kind='evidence' AND json_extract(data,'$.runId')=?",
      )
      .run(source.id);
    mode = "broken";
    await api(`/regressions/${saved.id}`, "PUT", {
      name: "Account regression",
      intervalMinutes: 5,
      maxScheduledRuns: 1,
    });
    app.store.update("agent", saved.id, {
      nextRunAt: Date.now() - 1,
      lastRunAt: Date.now() - 6 * 60000,
    });
    await runTest("failed", true);
    assert.equal(app.store.get("agent", saved.id).intervalMinutes, 0);
    assert.equal(app.store.get("agent", saved.id).scheduledRunsTotal, 1);
    await api(`/regressions/${saved.id}`, "PUT", { intervalMinutes: 5 }, 400);
    await api(
      `/regressions/${saved.id}`,
      "PUT",
      {
        assertion: {
          field: "body",
          operator: "contains",
          value: "Private account",
        },
      },
      400,
    );
    // An unavailable dependency cannot establish a target assertion result.
    await new Promise<void>((r) => target.close(() => r()));
    await runTest("blocked");
    const detail = await api(`/regressions/${saved.id}`);
    assert.equal(detail.runs.length, 4);
    assert.equal(detail.runs[0].result, "blocked");
    assert.equal(cookies[0], undefined);
    assert(cookies.filter((cookie) => cookie === undefined).length >= 5);
    const artifact =
      process.env.LUX_REGRESSION_ARTIFACT ||
      join(process.cwd(), "test-results/regression-tests.json");
    await mkdir(join(artifact, ".."), { recursive: true });
    await page.setViewportSize({ width: 390, height: 844 });
    await page.reload();
    await page.getByText("Blocked", { exact: true }).first().waitFor();
    assert(
      await page.evaluate(
        () => document.documentElement.scrollWidth <= innerWidth,
      ),
    );
    assert.deepEqual(browserErrors, []);
    await page.screenshot({
      path: join(artifact, "../regression-mobile.png"),
      fullPage: true,
    });
    await writeFile(
      artifact,
      JSON.stringify(
        {
          command: "node --test test/regression-tests.test.ts",
          target: "Disposable local HTTP app",
          modelCalls: 0,
          finding: candidate.id,
          test: saved.id,
          receipts,
        },
        null,
        2,
      ),
    );
  } finally {
    await browser.close();
    await app.close();
    if (target.listening)
      await new Promise<void>((r) => target.close(() => r()));
    await rm(directory, { recursive: true, force: true });
  }
});
