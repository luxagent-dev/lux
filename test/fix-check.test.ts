import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { build } from "esbuild";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:http";
import { createLux } from "./local-server.ts";
import { chromium } from "playwright";
import { Runner } from "../src/runner.ts";
import { AgentsAPI } from "../src/provider.ts";
import { projectSchema, agentSchema, redact, inScope } from "../src/domain.ts";
import type { Records, Run } from "../src/domain.ts";
import { findingResolutions, prepareFix, fixReview } from "../src/fix-check.ts";

class NoModel extends AgentsAPI {
  override async create(): Promise<never> {
    throw new Error("A fix check must not call a model");
  }
}
async function fixture(browser = false, fullDomain = false) {
  const directory = await mkdtemp(join(tmpdir(), "lux-fix-check-"));
  let fixed = false;
  const requests: { path: string; cookie?: string }[] = [];
  const target = createServer((req, res) => {
    requests.push({ path: req.url!, cookie: req.headers.cookie });
    res.writeHead(fixed ? 401 : 200, {
      "content-type": browser ? "text/html" : "application/json",
      "set-cookie": "visit=yes; Path=/",
    });
    res.end(
      browser
        ? `<html><body>${fixed ? "Correct response" : "Broken response"}</body></html>`
        : '{"authenticated":false}',
    );
  });
  await new Promise<void>((resolve) => target.listen(0, "127.0.0.1", resolve));
  const address = target.address() as { port: number };
  const origin = `http://127.0.0.1:${address.port}`;
  const app = await createLux({ directory, port: 0, worker: false });
  const { store, runner } = app;
  runner.api = new NoModel();
  const project = store.insert(
    "project",
    projectSchema.parse({ name: "Fix target", origin, allowLocal: true }),
  );
  const agent = store.insert(
    "agent",
    agentSchema.parse({
      mode: "first",
      projectId: project.id,
      name: "Saved login",
      task: "Invalid credentials must return HTTP 401.",
      rules: fullDomain ? [] : [{ path: "/login", methods: ["GET"] }],
      maxActions: 40,
      maxMinutes: 10,
    }),
  );
  const source = await runner.startRun(agent.id);
  const original = store.update("run", source.id, {
    state: "verifying",
    phase: "verify",
  });
  const evidence = browser
    ? await runner.executor.browserAction(original, {
        identity: "original",
        action: "navigate",
        url: origin + "/login",
      })
    : await runner.executor.http(original, {
        identity: "original",
        method: "GET",
        url: origin + "/login",
      });
  const finding = store.insert("finding", {
    runId: source.id,
    projectId: project.id,
    title: "Login failure",
    surface: "/login",
    severity: "medium",
    expected: "Correct response",
    actual: "Broken response",
    basis: "Saved expectation",
    steps: "GET /login and check the response",
    evidenceIds: [evidence.id],
    assertion: browser
      ? { field: "body", operator: "contains", value: "Correct response" }
      : { field: "status", operator: "equals", value: 401 },
    status: "confirmed",
    fingerprint: "a".repeat(64),
  });
  store.update("run", source.id, { state: "completed" });
  await runner.executor.closeRun(source.id);
  return {
    origin: app.origin,
    store,
    runner,
    agent,
    source,
    finding,
    evidence,
    requests,
    setFixed: () => {
      fixed = true;
    },
    async close() {
      await app.close();
      await new Promise<void>((resolve) => target.close(() => resolve()));
      await rm(directory, { recursive: true, force: true });
    },
  };
}
async function complete(runner: Runner, run: Run) {
  for (let i = 0; i < 10; i++) {
    await runner.step(run.id);
    const current = await runner.store.get("run", run.id);
    if (current.state === "completed") return current;
  }
  throw new Error("Replay did not complete");
}
test("fix check replays only saved HTTP actions, preserves evidence, and uses fresh identities", async () => {
  const f = await fixture();
  try {
    f.store.update("agent", f.agent.id, {
      task: "Changed assignment",
      rules: [
        {
          path: "/unrelated",
          methods: ["GET"],
          purpose: "test",
          effect: "resource",
        },
      ],
    });
    const attempts = await Promise.allSettled([
      f.runner.startFix(f.finding.id),
      f.runner.startFix(f.finding.id),
    ]);
    assert.equal(attempts.filter((a) => a.status === "fulfilled").length, 1);
    const run = (
      attempts.find(
        (a) => a.status === "fulfilled",
      ) as PromiseFulfilledResult<Run>
    ).value;
    assert.equal(
      findingResolutions([f.finding], f.store.list("run"))[0]!.resolution,
      "open",
    );
    const failed = await complete(f.runner, run);
    assert.equal(failed.fixResult?.status, "still_failing");
    assert.equal(
      findingResolutions([f.finding], f.store.list("run"))[0]!.resolution,
      "still_failing",
    );
    f.setFixed();
    const passed = await complete(
      f.runner,
      await f.runner.startFix(f.finding.id),
    );
    assert.equal(passed.fixResult?.status, "fixed");
    assert.equal(
      findingResolutions([f.finding], f.store.list("run"))[0]!.resolution,
      "fixed",
    );
    assert.deepEqual(f.store.get("finding", f.finding.id), f.finding);
    assert(f.requests.every((r) => r.path === "/login" && !r.cookie));
    const contexts = f.store.list("evidence").map((e) => e.contextId);
    assert.equal(new Set(contexts).size, 3);
    const stopped = await f.runner.startFix(f.finding.id);
    await f.runner.control(stopped.id, "stop");
    await f.runner.step(stopped.id);
    assert.equal(
      findingResolutions([f.finding], f.store.list("run"))[0]!.resolution,
      "fixed",
    );
  } finally {
    await f.close();
  }
});
test("browser fix replay uses the saved navigation and assertion", async () => {
  const f = await fixture(true);
  try {
    f.setFixed();
    const run = await complete(f.runner, await f.runner.startFix(f.finding.id));
    assert.equal(run.fixResult?.status, "fixed");
    assert(f.requests.every((r) => r.path === "/login" && !r.cookie));
  } finally {
    await f.close();
  }
});
test("fix preparation loads only the referenced verification context", async (t) => {
  const f = await fixture();
  try {
    f.store.insert("evidence", { ...f.evidence, contextId: f.source.id });
    const get = f.store.get.bind(f.store);
    const loaded: string[] = [];
    t.mock.method(f.store, "get", (kind: keyof Records, id: string) => {
      if (kind === "evidence") loaded.push(id);
      return get(kind, id);
    });
    const prepared = await prepareFix(f.store, f.finding.id);
    assert.equal(prepared.check.steps.length, 1);
    assert.deepEqual(loaded, [f.evidence.id]);
  } finally {
    await f.close();
  }
});
test("fix checks narrow a default domain scope to the saved actions", async () => {
  for (const browser of [false, true]) {
    const f = await fixture(browser, true);
    try {
      f.setFixed();
      const run = await f.runner.startFix(f.finding.id);
      assert(inScope("/login", "GET", run.snapshot));
      assert.equal(inScope("/other", "GET", run.snapshot), false);
      assert.equal(inScope("/login", "POST", run.snapshot), false);
      assert.equal((await complete(f.runner, run)).fixResult?.status, "fixed");
      assert(f.requests.every((request) => request.path === "/login"));
    } finally {
      await f.close();
    }
  }
});

test("browser response verification replays its parent action once", async () => {
  const f = await fixture(true);
  try {
    const response = f.store
      .forRun("evidence", f.source.id)
      .find((e) => e.kind === "browser_network")!;
    assert(response);
    f.store.update("finding", f.finding.id, {
      evidenceIds: [response.id],
      assertion: { field: "status", operator: "equals", value: 401 },
    });
    f.setFixed();
    const run = await complete(f.runner, await f.runner.startFix(f.finding.id));
    assert.equal(run.fixCheck?.steps.length, 1);
    assert.equal(run.fixResult?.status, "fixed");
    assert.equal(f.requests.length, 2);
  } finally {
    await f.close();
  }
});
test("a missing final response cannot reuse a passing earlier response", async () => {
  const f = await fixture(true);
  try {
    const network = f.store
      .forRun("evidence", f.source.id)
      .find((e) => e.kind === "browser_network")!;
    const lastNetwork = f.store.insert("evidence", network);
    f.store.insert("evidence", {
      ...f.evidence,
      action: { identity: "original", action: "inspect" },
    });
    f.store.update("finding", f.finding.id, {
      evidenceIds: [lastNetwork.id],
      assertion: { field: "status", operator: "equals", value: 401 },
    });
    f.setFixed();
    const run = await f.runner.startFix(f.finding.id);
    assert.equal(run.fixCheck?.steps.length, 2);
    await f.runner.step(run.id);
    await f.runner.step(run.id);
    await assert.rejects(f.runner.step(run.id), /matching response/);
    assert.equal(f.store.get("run", run.id).fixResult, undefined);
  } finally {
    await f.close();
  }
});
test("a blocked final browser action cannot clear a finding", async () => {
  const f = await fixture(true);
  try {
    const network = f.store
      .forRun("evidence", f.source.id)
      .find((e) => e.kind === "browser_network")!;
    f.store.update("finding", f.finding.id, {
      evidenceIds: [network.id],
      assertion: { field: "status", operator: "equals", value: 401 },
    });
    f.setFixed();
    const execute = f.runner.executor.browserAction.bind(f.runner.executor);
    f.runner.executor.browserAction = async (...args) => {
      const observed = await execute(...args);
      return {
        ...observed,
        observation: {
          ...observed.observation,
          blocked: ["A required request was blocked"],
        },
      };
    };
    const run = await f.runner.startFix(f.finding.id);
    await f.runner.step(run.id);
    await assert.rejects(f.runner.step(run.id), /matching response/);
    assert.equal(f.store.get("run", run.id).fixResult, undefined);
  } finally {
    await f.close();
  }
});
test("missing inputs, changed assertion targets, and lost identities cannot pass", async () => {
  const f = await fixture();
  try {
    f.store.update("finding", f.finding.id, { surface: "/other" });
    await assert.rejects(prepareFix(f.store, f.finding.id), /unavailable/);
    f.store.update("finding", f.finding.id, { surface: "/login" });
    const run = await f.runner.startFix(f.finding.id);
    await f.runner.step(run.id);
    await f.runner.executor.closeRun(run.id);
    await assert.rejects(f.runner.step(run.id), /identity was lost/);
    assert.equal(
      findingResolutions([f.finding], f.store.list("run"))[0]!.resolution,
      "open",
    );
    f.store.update("evidence", f.evidence.id, {
      action: {
        ...f.evidence.action,
        headers: { authorization: "[redacted]" },
      },
    });
    await assert.rejects(
      prepareFix(f.store, f.finding.id),
      /inputs were removed/,
    );
  } finally {
    await f.close();
  }
});
test("Verify fix button starts the saved check and shows its result", async () => {
  const f = await fixture();
  const browser = await chromium.launch();
  try {
    f.setFixed();
    const page = await browser.newPage();
    const ui = await build({
      entryPoints: [new URL("../web/main.tsx", import.meta.url).pathname],
      bundle: true,
      format: "esm",
      platform: "browser",
      write: false,
    });
    await page.route("**/app.js", (route) =>
      route.fulfill({
        contentType: "text/javascript",
        body: ui.outputFiles[0]!.text,
      }),
    );
    await page.route("**/kumo.css", (route) =>
      route.fulfill({ contentType: "text/css", body: "" }),
    );
    await page.route("**/api/findings/workspaces", (route) =>
      route.fulfill({
        json: [{ owner: "local", name: "My queue", current: true }],
      }),
    );
    await page.route("**/api/findings/team?**", (route) =>
      route.fulfill({
        json: { members: [{ userId: "local", role: "owner" }] },
      }),
    );
    await page.route("**/api/findings/search", (route) =>
      route.fulfill({
        json: {
          items: [
            {
              ...findingResolutions([f.finding], [f.source])[0],
              projectName: "Fix target",
              priority: "normal",
              queueState: "triage",
            },
          ],
          projects: [{ id: f.finding.projectId, name: "Fix target" }],
          total: 1,
          page: 1,
          pageSize: 50,
          states: [],
        },
      }),
    );
    await page.route(`**/api/findings/${f.finding.id}/queue`, (route) =>
      route.fulfill({
        json: {
          workspaceOwner: "local",
          canVerify: true,
          finding: {
            ...findingResolutions(
              [f.store.get("finding", f.finding.id)],
              f.store.list("run"),
            )[0],
            projectName: "Fix target",
            priority: "normal",
            queueState: "triage",
          },
          groupingFindings: [f.finding],
          activity: [],
          workflow: [
            { key: "triage", name: "Triage", category: "open" },
            { key: "fixed", name: "Fixed", category: "done" },
          ],
        },
      }),
    );
    await page.goto(f.origin + "/#findings");
    await page.setViewportSize({ width: 390, height: 844 });
    await page.getByRole("link", { name: /Login failure/ }).click();
    await page
      .getByRole("button", { name: "More finding actions", exact: true })
      .click();
    await page.getByRole("button", { name: "Verify", exact: true }).click();
    await page
      .getByRole("button", { name: "Start verification", exact: true })
      .click();
    await page
      .getByRole("heading", { name: "Verifying the finding", level: 2 })
      .waitFor();
    const run = f.store.list("run")[0]!;
    assert.equal(run.fixCheck?.findingId, f.finding.id);
    await page.goto(f.origin + "/#findings");
    await page.getByRole("link", { name: /Login failure/ }).click();
    await page
      .getByRole("button", { name: "More finding actions", exact: true })
      .click();
    await page.getByRole("button", { name: "Verify", exact: true }).waitFor();
    assert.equal(
      await page
        .getByRole("button", { name: "Verify", exact: true })
        .isDisabled(),
      true,
    );
    await complete(f.runner, run);
    await page.reload();
    await page.getByText("Not reproduced", { exact: true }).first().waitFor();
    assert.equal(
      await page.evaluate(
        () => document.documentElement.scrollWidth <= innerWidth,
      ),
      true,
    );
    await page
      .getByRole("button", { name: "More finding actions", exact: true })
      .click();
    await page
      .getByRole("link", { name: "Latest verification", exact: true })
      .click();
    await page.getByRole("heading", { name: "Assertion result" }).waitFor();
    assert.equal(f.requests.length, 2);
  } finally {
    await browser.close();
    await f.close();
  }
});
test("redaction preserves only safe credential references, never literal secrets", () => {
  assert.equal(redact({ password: "literal-secret" }).password, "[redacted]");
  assert.equal(
    redact({ password: "{{secret:password}}" }).password,
    "{{secret:password}}",
  );
  assert.equal(
    redact('{"password":"{{secret:password}}"}'),
    '{"password":"{{secret:password}}"}',
  );
  assert.equal(
    redact({ authorization: "Bearer {{env:LUX_TARGET_AUTH}}" }).authorization,
    "Bearer {{env:LUX_TARGET_AUTH}}",
  );
  assert.equal(
    redact({ authorization: "Bearer actual-secret" }).authorization,
    "[redacted]",
  );
  assert.equal(
    redact('{"password":"actual-secret"}'),
    '{"password":"[redacted]"}',
  );
  assert.equal(
    redact({ password: "{{env:OPENAI_API_KEY}}" }).password,
    "[redacted]",
  );
});

test("saved worker actions accept null optionals but reject missing required inputs", async () => {
  const f = await fixture();
  try {
    const action = {
      ...f.evidence.action,
      headers: null,
      body: null,
      cleanup: null,
    };
    f.store.update("evidence", f.evidence.id, { action });
    const prepared = await prepareFix(f.store, f.finding.id);
    assert(!("headers" in prepared.check.steps[0]!.action));
    assert(!("body" in prepared.check.steps[0]!.action));
    f.setFixed();
    const run = await complete(f.runner, await f.runner.startFix(f.finding.id));
    assert.equal(run.fixResult?.status, "fixed");
    f.store.update("evidence", f.evidence.id, {
      action: { ...action, url: null },
    });
    await assert.rejects(() => prepareFix(f.store, f.finding.id));
    f.store.update("evidence", f.evidence.id, {
      action: { ...action, headers: "invalid" },
    });
    await assert.rejects(() => prepareFix(f.store, f.finding.id));
  } finally {
    await f.close();
  }
});

test("Fix review binds the saved procedure and limits without replaying it", async () => {
  const f = await fixture();
  try {
    const before = f.requests.length;
    const prepared = await prepareFix(f.store, f.finding.id);
    const review = fixReview(prepared);
    assert.equal(f.requests.length, before);
    assert.equal(review.maxMinutes, 10);
    assert.equal(review.maxActions, 40);
    assert.equal(review.sourceRunId, f.source.id);
    assert.equal(
      review.target,
      new URL(f.evidence.observation.url as string).origin,
    );
    assert.match(review.revision, /^[a-f0-9]{24}$/);
    assert.equal(
      fixReview(await prepareFix(f.store, f.finding.id)).revision,
      review.revision,
    );
    f.store.update("run", f.source.id, {
      snapshot: {
        ...f.source.snapshot,
        agent: { ...f.source.snapshot.agent, maxMinutes: 2 },
      },
    });
    assert.notEqual(
      fixReview(await prepareFix(f.store, f.finding.id)).revision,
      review.revision,
    );
    const changed = await prepareFix(f.store, f.finding.id);
    assert.throws(() => fixReview(changed, review.revision), /changed/);
  } finally {
    await f.close();
  }
});
