import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { Store } from "./sqlite-store.ts";
import { stripDependencyCredentials } from "../src/executor.ts";
import { Runner } from "../src/runner.ts";
import { toolActivity } from "../src/activity.ts";
import { activityDetailsSchema } from "../src/domain.ts";
import { AgentsAPI } from "../src/provider.ts";
import {
  agentSchema,
  agentDraftSchema,
  projectSchema,
  inScope,
  overlap,
  MODEL,
  evidenceSummary,
  canAssert,
  canPropose,
  checkAssertion,
} from "../src/domain.ts";
import { defaultScope, HTTP_METHODS, isDefaultScope } from "../src/scope.ts";
import { schemas } from "../src/tools.ts";
import type { Evidence } from "../src/domain.ts";
import type { PendingAction, ToolResult } from "../src/provider.ts";
import { isPublicAddress, safeRequest } from "../src/network.ts";
import { createTarget } from "./target.ts";
import { createLux } from "./local-server.ts";
import { createServer } from "node:http";
import { APIError } from "openai";
import { preflight } from "../src/preflight.ts";
import {
  guardLuxTestSchedule,
  startsLuxRun,
  startsLuxRunThroughMcp,
} from "../src/self-test.ts";

test("activity summaries distinguish results and exclude raw tool data", () => {
  for (const [status, prefix] of [
    ["planned", "Added to test plan"],
    ["passed", "Test passed"],
    ["blocked", "Test blocked"],
    ["bug", "Bug recorded"],
  ]) {
    const event = toolActivity({ id: "run", phase: "explore" }, "coverage", {
      success: true,
      output: JSON.stringify({
        description: "Login",
        status,
        evidenceIds: [],
        body: "private response",
        password: "private password",
      }),
    });
    assert.equal(event.message, `${prefix}: Login`);
    activityDetailsSchema.parse(event.details);
    assert(!JSON.stringify(event).includes("private"));
  }
  assert.throws(() =>
    activityDetailsSchema.parse({
      tool: "coverage",
      phase: "explore",
      outcome: "recorded",
      evidenceIds: [],
      body: "not permitted",
    }),
  );
});

test("trace summaries retain operation metadata but omit input and response bodies", () => {
  const evidence: Evidence = {
    id: "evidence",
    createdAt: new Date().toISOString(),
    runId: "run",
    phase: "explore",
    kind: "browser",
    contextId: "identity",
    action: { action: "fill", selector: "#email", value: "private input" },
    observation: {
      url: "https://example.test/login",
      body: "private response",
      controls: ["private control"],
    },
  };
  const summary = evidenceSummary(evidence);
  assert.deepEqual(summary.action, { method: undefined, action: "fill" });
  assert.deepEqual(summary.observation, {
    url: "https://example.test/login",
    status: undefined,
  });
  assert(!JSON.stringify(summary).includes("private"));
  assert.equal(evidence.action.value, "private input");
});

class QuietAPI extends AgentsAPI {
  override async latestTurn(_id: string) {
    return null as Awaited<ReturnType<AgentsAPI["latestTurn"]>>;
  }
  override async retrieve(id: string) {
    return {
      id,
      agent: { model: MODEL },
      status: "idle",
      required_actions: [],
    } as unknown as Awaited<ReturnType<AgentsAPI["retrieve"]>>;
  }
  results: ToolResult[] = [];
  cancellations: string[] = [];
  override async cancel(id: string) {
    this.cancellations.push(id);
  }
  override async result(
    _id: string,
    _action: PendingAction,
    result: ToolResult,
  ) {
    this.results.push(result);
  }
  override async message(_id: string, _message: string) {}
}
async function setup() {
  const directory = await mkdtemp(join(tmpdir(), "lux-test-")),
    target = await createTarget();
  const store = new Store(directory),
    api = new QuietAPI(),
    runner = new Runner(store, api);
  const project = store.insert(
    "project",
    projectSchema.parse({
      name: "Test",
      origin: target.origin,
      allowLocal: true,
      notes: "Invalid credentials must return HTTP 401.",
    }),
  );
  const agent = store.insert(
    "agent",
    agentSchema.parse({
      mode: "first",
      maxFindings: 1,
      projectId: project.id,
      name: "Login",
      requireCleanup: true,
      task: "Invalid credentials must return HTTP 401.",
      rules: [
        { path: "/login", methods: ["GET"] },
        { path: "/api/login", methods: ["POST"], effect: "session" },
        { path: "/api/correct/login", methods: ["POST"], effect: "session" },
        { path: "/api/accounts", methods: ["POST"], purpose: "support" },
        {
          path: "/api/accounts/*",
          methods: ["GET", "DELETE"],
          purpose: "support",
        },
        { path: "/api/session", methods: ["GET"], purpose: "support" },
        { path: "/api/secret", methods: ["GET"] },
        { path: "/redirect", methods: ["GET"] },
      ],
    }),
  );
  const run = await runner.startRun(agent.id);
  store.update("run", run.id, {
    state: "running",
    sessionId: "explorer",
    explorerSessionId: "explorer",
  });
  return {
    directory,
    target,
    store,
    api,
    runner,
    agent,
    project,
    get run() {
      return store.get("run", run.id);
    },
    close: async () => {
      await runner.close();
      store.close();
      await target.close();
      await rm(directory, { recursive: true, force: true });
    },
  };
}
const candidate = (e: Evidence) => ({
  title: "Invalid login returns success status",
  severity: "medium",
  surface: "/api/login",
  expected: "HTTP 401",
  basis: "Invalid credentials must return HTTP 401.",
  actual: "HTTP 200",
  steps: "POST invalid credentials to /api/login.",
  evidenceIds: [e.id],
  assertion: { field: "status", operator: "equals", value: 401 },
});
async function recordCoverage(
  s: Awaited<ReturnType<typeof setup>>,
  evidence: Evidence[],
) {
  return s.runner.tool(s.run, "coverage", {
    key: "login",
    description: "Invalid login",
    status: "planned",
    evidenceIds: evidence.map((e) => e.id),
  });
}

test("a Lux test run cannot start another Lux run", async () => {
  const s = await setup();
  const previousOrigin = process.env.APP_ORIGIN;
  process.env.APP_ORIGIN = s.target.origin;
  try {
    const other = s.store.insert(
      "agent",
      agentSchema.parse({
        ...s.agent,
        name: "Other",
        rules: [{ path: "/other", methods: ["GET"] }],
      }),
    );
    await assert.rejects(
      s.runner.startRun(other.id),
      /A Lux test run is active/,
    );
    assert.throws(
      () =>
        guardLuxTestSchedule(s.store.active(), {
          ...other,
          intervalMinutes: 60,
        }),
      /A Lux test run is active/,
    );
    const check = await preflight(s.store, other.id, async () => true);
    assert.equal(check.ready, false);
    assert.match(
      check.checks.find((item) => item.label === "Run conflict")!.detail,
      /A Lux test run is active/,
    );
    await assert.rejects(
      s.runner.executor.guard(
        s.run,
        `/api/agents/${other.id}/runs`,
        "POST",
        false,
        false,
        false,
      ),
      /Lux agents cannot start Lux runs/,
    );
    assert(
      startsLuxRun(
        new URL(`/api/v1/findings/${other.id}/verify-fix`, s.target.origin),
        "POST",
      ),
    );
    assert(
      startsLuxRunThroughMcp(
        new URL("/mcp", s.target.origin),
        "lux_post_agents_by_id_runs",
      ),
    );
    assert(
      startsLuxRun(
        new URL(`/api/runs/${other.id}/continue`, s.target.origin),
        "POST",
      ),
    );
    assert(
      startsLuxRunThroughMcp(
        new URL("/mcp", s.target.origin),
        "lux_post_runs_by_id_continue",
      ),
    );
    assert.equal(
      startsLuxRun(new URL("/api/agents", s.target.origin), "POST"),
      false,
    );
    s.store.update("run", s.run.id, { state: "completed" });
    await s.runner.startRun(other.id);
  } finally {
    if (previousOrigin === undefined) delete process.env.APP_ORIGIN;
    else process.env.APP_ORIGIN = previousOrigin;
    await s.close();
  }
});

test("new agents have a cost limit and maximum technical ceilings", () => {
  const input = {
    projectId: randomUUID(),
    name: "Cost guard",
    task: "Check the target",
  };
  const agent = agentSchema.parse(input);
  assert.equal(agent.maxCostCents, 250);
  assert.equal(agent.maxMinutes, 120);
  assert.equal(agent.maxActions, undefined);
  assert.throws(() =>
    agentSchema.parse({ mode: "first", ...input, maxCostCents: 0 }),
  );
  assert.equal(
    agentSchema.parse({ ...input, mode: "vanilla" }).mode,
    "vanilla",
  );
  assert.doesNotThrow(() =>
    agentSchema.parse({ ...input, mode: "vanilla", intervalMinutes: 5 }),
  );
});

test("preflight blocks an old agent without a cost limit", async () => {
  const s = await setup();
  try {
    s.store.update("agent", s.agent.id, { maxCostCents: 0 });
    const result = await preflight(s.store, s.agent.id, async () => true);
    assert.equal(result.ready, false);
    assert.equal(
      result.checks.find((check) => check.label === "Projected cost limit")
        ?.status,
      "fail",
    );
  } finally {
    await s.close();
  }
});

test("scope rejects other hosts, prefixes, encoded paths, private addresses and invalid rules", async () => {
  const s = await setup();
  try {
    assert.equal(inScope("/api/login", "POST", s.run.snapshot), true);
    assert.equal(inScope("/api/login/other", "POST", s.run.snapshot), false);
    assert.equal(
      inScope("https://elsewhere.test/api/login", "POST", s.run.snapshot),
      false,
    );
    assert.equal(
      inScope("/api/accounts/%2fsecret", "GET", s.run.snapshot),
      false,
    );
    assert.equal(
      inScope("/api/accounts/1", "GET", s.run.snapshot, true),
      false,
    );
    assert.throws(() =>
      agentSchema.parse({
        ...s.agent,
        rules: [{ path: "/api/*/x", methods: ["GET"] }],
      }),
    );
    assert.equal(overlap(s.agent, { ...s.agent, name: "Other" }), true);
    await assert.rejects(() => s.runner.startRun(s.agent.id), /unfinished run/);
    for (const ip of [
      "127.0.0.1",
      "10.0.0.2",
      "169.254.169.254",
      "::1",
      "::ffff:127.0.0.1",
      "fc00::1",
      "2001::1234",
      "2001:0db8::1",
      "2002:7f00:1::1",
      "3fff:0fff::1",
    ])
      assert.equal(isPublicAddress(ip), false);
    assert.equal(isPublicAddress("2001:4860:4860::8888"), true);
    assert.equal(isPublicAddress("2606:4700:4700::1111"), true);
    await assert.rejects(
      safeRequest(s.target.origin, { allowLocal: false }),
      /Private network/,
    );
    await assert.rejects(
      s.runner.executor.http(s.run, {
        url: "/outside",
        method: "GET",
        identity: "a",
      }),
      /Outside scope/,
    );
    assert.equal(s.target.requests.length, 0);
  } finally {
    await s.close();
  }
});
test("optional scope allows the project domain and retains execution safeguards", async () => {
  const s = await setup();
  try {
    const { rules: _rules, ...input } = s.agent;
    for (const supplied of [undefined, []]) {
      const agent = agentSchema.parse({
        ...input,
        rules: supplied,
      });
      assert(isDefaultScope(agent.rules));
      assert.deepEqual(
        agentDraftSchema.parse({ ...input, rules: supplied }).rules,
        defaultScope(),
      );
      const snapshot = { project: s.project, agent: { ...s.agent, ...agent } };
      for (const method of schemas.http_request.shape.method.options) {
        assert(HTTP_METHODS.includes(method));
        for (const path of ["/", "/login", "/nested/path?x=1"])
          assert(inScope(path, method, snapshot, true));
      }
      for (const url of [
        "https://elsewhere.test/",
        "//elsewhere.test/",
        "https://user:pass@example.test/",
      ])
        assert.equal(inScope(url, "GET", snapshot), false);
      assert.equal(inScope("/a/%2fsecret", "GET", snapshot), true);
      assert.equal(inScope("/a/%2fsecret", "POST", snapshot), false);
      assert(overlap(agent, s.agent));
      assert(overlap(s.agent, agent));
      assert.equal(overlap(agent, { ...agent, projectId: "other" }), false);
      assert.equal(overlap(agent, { ...agent, role: "Other role" }), false);
      s.store.update("run", s.run.id, { snapshot });
      const response = await s.runner.executor.http(s.run, {
        url: "/login",
        method: "GET",
        identity: "default-scope",
      });
      assert.equal(response.observation.status, 200);
      await assert.rejects(
        s.runner.executor.http(s.run, {
          url: "/api/accounts",
          method: "POST",
          identity: "default-scope",
        }),
        /Register disposable resource cleanup/,
      );
      await assert.rejects(
        s.runner.executor.http(s.run, {
          url: "https://elsewhere.test/",
          method: "GET",
          identity: "default-scope",
        }),
        /Outside scope/,
      );
    }
    const restricted = agentSchema.parse({
      ...input,
      rules: [{ path: "/login", methods: ["GET"] }],
    });
    assert.equal(
      inScope("/other", "GET", {
        project: s.project,
        agent: { ...s.agent, ...restricted },
      }),
      false,
    );
    assert.equal(
      inScope("/login", "POST", {
        project: s.project,
        agent: { ...s.agent, ...restricted },
      }),
      false,
    );
    assert.throws(() =>
      agentSchema.parse({
        ...input,
        rules: [{ path: "bad", methods: ["GET"] }],
      }),
    );
    assert.throws(() =>
      agentSchema.parse({
        ...input,
        rules: [{ path: "/", methods: [] }],
      }),
    );
    assert.throws(() => agentSchema.parse({ ...input, rules: null }));
    const first = defaultScope();
    first[0]!.methods.pop();
    assert.equal(defaultScope()[0]!.methods.length, HTTP_METHODS.length);
  } finally {
    await s.close();
  }
});

test("concurrent page dependencies share one run state check", async () => {
  const s = await setup();
  try {
    const run = s.run;
    const get = s.store.get.bind(s.store);
    let reads = 0;
    s.store.get = ((kind: Parameters<typeof get>[0], id: string) => {
      if (kind === "run") reads++;
      return get(kind, id);
    }) as typeof s.store.get;
    await Promise.all(
      Array.from({ length: 50 }, () =>
        s.runner.executor.guard(run, "/asset.js", "GET", false, true, false),
      ),
    );
    assert.equal(reads, 1);
  } finally {
    await s.close();
  }
});

test("control-origin targets use normal HTTP, browser, and cleanup rules", async () => {
  const s = await setup();
  const savedPort = process.env.PORT;
  process.env.PORT = new URL(s.target.origin).port;
  try {
    const agent = {
      ...s.agent,
      ...agentSchema.parse({ ...s.agent, rules: [] }),
    };
    s.store.update("agent", agent.id, agent);
    s.store.update("run", s.run.id, {
      snapshot: { project: s.project, agent },
    });
    await assert.rejects(s.runner.startRun(agent.id), /overlap|unfinished/);
    await assert.rejects(
      s.runner.executor.http(s.run, {
        url: "/api/accounts",
        method: "POST",
        body: "{}",
        identity: "default",
      }),
      /Register disposable resource cleanup/,
    );
    await assert.rejects(
      s.runner.executor.http(s.run, {
        url: "https://elsewhere.test/",
        method: "GET",
        identity: "default",
      }),
      /Outside scope/,
    );
    await assert.rejects(
      s.runner.executor.http(
        {
          ...s.run,
          snapshot: {
            ...s.run.snapshot,
            project: { ...s.project, allowLocal: false },
          },
        },
        { url: "/login", method: "GET", identity: "private" },
      ),
      /Private network/,
    );
    await s.runner.tool(s.run, "http_request", {
      url: "/api/accounts",
      method: "POST",
      body: "{}",
      identity: "default",
      cleanup: {
        label: "Test account",
        method: "DELETE",
        url: "/api/accounts/{{response.id}}",
        verifyUrl: "/api/accounts/{{response.id}}",
        absentStatus: 404,
        identity: "default",
      },
    });
    for (const method of HTTP_METHODS) {
      const result = await s.runner.executor.http(s.run, {
        url: "/login",
        method,
        identity: "default",
      });
      assert.equal(result.observation.status, 200);
      assert(
        s.target.requests.some(
          (request) => request.path === "/login" && request.method === method,
        ),
      );
    }
    const page = await s.runner.executor.browserAction(s.run, {
      url: s.target.origin + "/outside",
      action: "navigate",
      identity: "browser",
    });
    assert.equal(page.observation.url, s.target.origin + "/outside");
    assert.equal(s.target.accounts.size, 1);
    await s.runner.control(s.run.id, "stop");
    await s.runner.step(s.run.id);
    assert.equal(s.run.state, "stopped");
    assert.equal(s.target.accounts.size, 0);
    assert.equal(s.store.forRun("resource", s.run.id)[0]!.state, "complete");
  } finally {
    if (savedPort === undefined) delete process.env.PORT;
    else process.env.PORT = savedPort;
    await s.close();
  }
});

test("tool outputs are durable and duplicate required actions never repeat a write", async () => {
  const s = await setup();
  try {
    const action: PendingAction = {
      type: "function_call",
      turn_id: "turn",
      call_id: "call",
      name: "http_request",
      arguments: {
        url: "/api/login",
        method: "POST",
        body: "{}",
        identity: "a",
      },
    };
    await s.runner.execute(s.run, action);
    await s.runner.execute(s.run, action);
    assert.equal(s.target.requests.length, 1);
    assert.equal(s.api.results.length, 2);
    const events = s.store.forRun("event", s.run.id).filter((e) => e.details);
    assert.equal(events.length, 1);
    assert.equal(events[0]!.message, "POST /api/login returned HTTP 200");
    assert.equal(events[0]!.details!.evidenceIds.length, 1);
    s.store.beginCall(s.run.id, "explore:explorer", "unknown");
    await assert.rejects(
      s.runner.execute(s.run, { ...action, call_id: "unknown" }),
      /unknown result/,
    );
    assert.equal(s.target.requests.length, 1);
  } finally {
    await s.close();
  }
});
test("long tool errors remain redacted, fit event limits, and reach the model", async () => {
  const s = await setup();
  try {
    const password = "private-test-credential";
    s.runner.executor.login = {
      projectId: s.run.snapshot.project.id,
      username: "a",
      password,
    };
    s.runner.tool = async () => {
      throw new Error(password + "x".repeat(13000));
    };
    await s.runner.execute(s.run, {
      type: "function_call",
      turn_id: "long",
      call_id: "long",
      name: "mcp",
      arguments: {},
    });
    const event = s.store.forRun("event", s.run.id).at(-1)!;
    assert.equal(event.message.length, 300);
    assert.equal(event.details!.description!.length, 12000);
    assert(event.details!.description!.endsWith(" [truncated]"));
    activityDetailsSchema.parse(event.details);
    assert(!JSON.stringify(event).includes(password));
    assert.equal(event.details!.phase, "explore");
    assert.equal(event.details!.outcome, "failed");
    assert.equal(s.api.results.length, 1);
  } finally {
    await s.close();
  }
});

test("coverage activity keeps the result at event time and reports failed updates", async () => {
  const s = await setup();
  try {
    const action: PendingAction = {
      type: "function_call",
      turn_id: "plan",
      call_id: "plan",
      name: "coverage",
      arguments: {
        key: "login",
        description: "Login and session persistence",
        status: "planned",
        evidenceIds: [],
      },
    };
    await s.runner.execute(s.run, action);
    const planned = s.store.forRun("event", s.run.id).at(-1)!;
    assert.equal(
      planned.message,
      "Added to test plan: Login and session persistence",
    );
    assert.equal(planned.details!.coverageStatus, "planned");
    await s.runner.execute(s.run, {
      ...action,
      call_id: "invalid-pass",
      arguments: {
        ...schemas.coverage.parse(action.arguments),
        status: "passed",
      },
    });
    const failed = s.store.forRun("event", s.run.id).at(-1)!;
    assert.match(failed.message, /^Test plan update failed:.*needs evidence/);
    assert.match(failed.details!.description!, /needs evidence/);
    assert.equal(planned.details!.coverageStatus, "planned");
    const evidence = await s.runner.executor.http(s.run, {
      method: "GET",
      url: "/login",
      identity: "customer",
    });
    await s.runner.execute(s.run, {
      ...action,
      call_id: "passed",
      arguments: {
        ...schemas.coverage.parse(action.arguments),
        status: "passed",
        evidenceIds: [evidence.id],
      },
    });
    const passed = s.store.forRun("event", s.run.id).at(-1)!;
    assert.equal(passed.message, "Test passed: Login and session persistence");
    assert.deepEqual(passed.details!.evidenceIds, [evidence.id]);
    assert.equal(
      s.store.get("event", planned.id).details!.coverageStatus,
      "planned",
    );
  } finally {
    await s.close();
  }
});
test("confirmation rejects fabricated evidence, valid behavior, and reused contexts", async () => {
  const s = await setup();
  try {
    const e = await s.runner.executor.http(s.run, {
      url: "/api/login",
      method: "POST",
      body: "{}",
      identity: "a",
    });
    await assert.rejects(
      s.runner.tool(s.run, "candidate", {
        ...candidate(e),
        basis: "",
      }),
      /Too small/,
    );
    await assert.rejects(
      s.runner.tool(s.run, "candidate", {
        ...candidate(e),
        assertion: { field: "status", operator: "equals", value: 200 },
      }),
      /does not violate/,
    );
    await recordCoverage(s, [e]);
    const f = (await s.runner.tool(s.run, "candidate", {
      ...candidate(e),
      basis:
        "The assignment requires HTTP 401 when login credentials are invalid.",
    })) as {
      id: string;
    };
    s.store.update("run", s.run.id, {
      phase: "verify",
      state: "verifying",
      sessionId: "verifier",
    });
    await assert.rejects(
      s.runner.tool(s.run, "verdict", {
        decision: "confirmed",
        explanation: "It is broken",
        actual: "The separate request returned HTTP 200.",
        steps: "Send invalid credentials from a separate identity.",
        evidenceIds: [e.id],
      }),
      /new matching evidence/,
    );
    const fresh = await s.runner.executor.http(s.run, {
      url: "/api/login",
      method: "POST",
      body: "{}",
      identity: "a",
    });
    await s.runner.tool(s.run, "verdict", {
      decision: "confirmed",
      knownFindingsRevision: (await s.store.knownFindings(s.run.id, {}))
        .revision,
      explanation: "Separate identity reproduces HTTP 200 for invalid login.",
      actual: "The separate request returned HTTP 200.",
      steps: "Send invalid credentials from a separate identity.",
      evidenceIds: [fresh.id],
    });
    assert.equal(s.store.get("finding", f.id).status, "confirmed");
    assert.notEqual(e.contextId, fresh.contextId);
  } finally {
    await s.close();
  }
});

test("a partly redacted page can start review, but confirmation needs clear new evidence", async () => {
  const s = await setup();
  try {
    const page = (
      phase: "explore" | "verify",
      body: string,
      contextId: string,
    ) =>
      s.store.insert("evidence", {
        runId: s.run.id,
        phase,
        kind: "browser",
        action: { action: "inspect", identity: contextId },
        observation: {
          url: s.target.origin + "/login",
          body,
          bodyTruncated: false,
          blocked: [],
        },
        contextId,
      });
    const original = page(
      "explore",
      "Account [redacted]\nActive tokens\nToken Expires Action",
      "explorer-page",
    );
    const expected = {
      field: "body" as const,
      operator: "contains" as const,
      value: "Scopes",
    };
    assert(canPropose(original, expected));
    assert(!canAssert(original, expected));
    assert(
      canAssert(original, {
        field: "body",
        operator: "not_contains",
        value: "Token",
      }),
    );
    assert(
      !canAssert(original, {
        field: "body",
        operator: "not_contains",
        value: "[redacted]",
      }),
    );
    assert(!canPropose(page("explore", "[redacted]", "empty-page"), expected));
    assert(
      !canPropose(
        {
          ...original,
          observation: { ...original.observation, bodyTruncated: true },
        },
        expected,
      ),
    );
    await recordCoverage(s, [original]);
    const proposal = {
      title: "Token scopes are missing on a narrow screen",
      severity: "medium",
      surface: "/login",
      expected: "Active tokens show their scopes.",
      basis:
        "The token page promises scoped access and needs to show each token's scope.",
      actual: "The token table shows only the token, expiry, and action.",
      steps: "Open the token page at a narrow width and inspect the table.",
      evidenceIds: [original.id],
      assertion: expected,
    };
    await s.runner.execute(s.run, {
      type: "function_call",
      turn_id: "rejected-proposal",
      call_id: "rejected-proposal",
      name: "candidate",
      arguments: {
        ...proposal,
        assertion: { ...expected, value: "Token" },
      },
    });
    const rejected = s.store.forRun("event", s.run.id).at(-1)!;
    assert.equal(rejected.details!.outcome, "failed");
    assert.match(rejected.message, /Token scopes are missing/);
    assert.deepEqual(rejected.details!.evidenceIds, [original.id]);
    const finding = (await s.runner.tool(s.run, "candidate", proposal)) as {
      id: string;
    };
    s.store.update("run", s.run.id, {
      phase: "verify",
      state: "verifying",
      sessionId: "verifier",
    });
    const broad = page(
      "verify",
      "Account [redacted]\nActive tokens\nToken Expires Action",
      "verifier-page",
    );
    const verdict = {
      decision: "confirmed",
      explanation: "The token table still omits scopes in a separate session.",
      actual: "The token table shows no scopes.",
      steps: "Open the token page at a narrow width in a new session.",
    };
    await assert.rejects(
      s.runner.tool(s.run, "verdict", { ...verdict, evidenceIds: [broad.id] }),
      /new matching evidence/,
    );
    const scoped = page(
      "verify",
      "Active tokens\nToken Expires Action",
      "verifier-page",
    );
    await s.runner.tool(s.run, "verdict", {
      ...verdict,
      evidenceIds: [scoped.id],
      knownFindingsRevision: (await s.store.knownFindings(s.run.id, {}))
        .revision,
    });
    assert.equal(s.store.get("finding", finding.id).status, "confirmed");
  } finally {
    await s.close();
  }
});
test("pause gates all new actions and resume keeps the remaining time", async () => {
  const s = await setup();
  try {
    await s.runner.control(s.run.id, "pause");
    await assert.rejects(
      s.runner.executor.http(s.run, {
        url: "/api/login",
        method: "POST",
        identity: "a",
      }),
      /not accepting/,
    );
    await s.runner.step(s.run.id);
    assert.equal(s.run.state, "paused");
    assert.deepEqual(s.api.cancellations, ["explorer"]);
    const remaining = s.run.remainingMs!;
    await s.runner.control(s.run.id, "resume");
    assert.equal(s.run.state, "running");
    assert.ok(Math.abs(s.run.deadline - Date.now() - remaining) < 100);
  } finally {
    await s.close();
  }
});
test("first-finding completion records verified coverage and preserves the negative control and untested work", async () => {
  const s = await setup();
  try {
    const failure = await s.runner.executor.http(s.run, {
      url: "/api/login",
      method: "POST",
      body: "{}",
      identity: "explorer",
    });
    const control = await s.runner.executor.http(s.run, {
      url: "/api/correct/login",
      method: "POST",
      body: "{}",
      identity: "control",
    });
    await recordCoverage(s, [failure]);
    await assert.rejects(
      s.runner.tool(s.run, "coverage", {
        key: "login",
        description: "Invalid login",
        status: "bug",
        evidenceIds: [failure.id],
      }),
      /verified finding/,
    );
    await s.runner.tool(s.run, "coverage", {
      key: "control",
      description: "Expected invalid login rejection",
      status: "passed",
      evidenceIds: [control.id],
    });
    await s.runner.tool(s.run, "coverage", {
      key: "future",
      description: "Untested work",
      status: "planned",
      evidenceIds: [],
    });
    await s.runner.execute(s.run, {
      type: "function_call",
      call_id: "candidate",
      turn_id: "explore-turn",
      name: "candidate",
      arguments: candidate(failure),
    });
    assert.equal(s.run.phase, "verify");
    s.store.update("run", s.run.id, { sessionId: "verifier" });
    const fresh = await s.runner.executor.http(s.run, {
      url: "/api/login",
      method: "POST",
      body: "{}",
      identity: "verifier",
    });
    await s.runner.execute(s.run, {
      type: "function_call",
      call_id: "verdict",
      turn_id: "verify-turn",
      name: "verdict",
      arguments: {
        decision: "confirmed",
        knownFindingsRevision: (await s.store.knownFindings(s.run.id, {}))
          .revision,
        explanation: "Fresh identity reproduced the failure.",
        actual: "The fresh request returned HTTP 200.",
        steps: "Send invalid credentials from a fresh identity.",
        evidenceIds: [fresh.id, control.id],
      },
    });
    assert.equal(s.run.completionRequested, true);
    await s.runner.step(s.run.id);
    await s.runner.step(s.run.id);
    assert.equal(s.run.state, "completed");
    const rows = s.store.forRun("coverage", s.run.id);
    assert.equal(rows.find((c) => c.key === "login")!.status, "bug");
    assert.deepEqual(rows.find((c) => c.key === "login")!.evidenceIds, [
      failure.id,
      fresh.id,
    ]);
    assert.equal(rows.find((c) => c.key === "control")!.status, "passed");
    assert.equal(rows.find((c) => c.key === "future")!.status, "planned");
    // The control was included in the verdict, but it is not evidence of a bug.
    await assert.rejects(
      s.runner.tool({ ...s.run, phase: "explore" }, "coverage", {
        key: "control",
        description: "Expected invalid login rejection",
        status: "bug",
        evidenceIds: [control.id],
      }),
      /verified finding/,
    );
  } finally {
    await s.close();
  }
});

test("coverage verdict updates are repeatable and never turn rejection into a pass", async () => {
  for (const decision of ["rejected", "unresolved", "duplicate"] as const) {
    const s = await setup();
    try {
      const failure = await s.runner.executor.http(s.run, {
        url: "/api/login",
        method: "POST",
        body: "{}",
        identity: "explorer",
      });
      await recordCoverage(s, [failure]);
      const finding = (await s.runner.tool(
        s.run,
        "candidate",
        candidate(failure),
      )) as import("../src/domain.ts").Finding;
      const updated = s.store.update("finding", finding.id, {
        status: decision,
      });
      await s.runner.updateFindingCoverage(s.run, updated);
      await s.runner.updateFindingCoverage(s.run, updated);
      const row = s.store.forRun("coverage", s.run.id)[0]!;
      assert.equal(
        row.status,
        decision === "duplicate"
          ? "bug"
          : decision === "unresolved"
            ? "blocked"
            : "planned",
      );
      assert.deepEqual(row.evidenceIds, [failure.id]);
    } finally {
      await s.close();
    }
  }
});
test("resource writes need registered cleanup; deletion is independently verified", async () => {
  const s = await setup();
  try {
    await assert.rejects(
      s.runner.executor.http(s.run, {
        url: "/api/accounts",
        method: "POST",
        identity: "a",
        body: "{}",
      }),
      /cleanup before a write/,
    );
    await s.runner.tool(s.run, "http_request", {
      url: "/api/accounts",
      method: "POST",
      body: '{"email":"disposable@example.test"}',
      identity: "a",
      cleanup: {
        label: "Disposable account",
        method: "DELETE",
        url: "/api/accounts/{{response.id}}",
        verifyUrl: "/api/accounts/{{response.id}}",
        absentStatus: 404,
        identity: "a",
      },
    });
    assert.equal(s.target.accounts.size, 1);
    await s.runner.control(s.run.id, "stop");
    await s.runner.step(s.run.id);
    assert.equal(s.target.accounts.size, 0);
    assert.equal(s.run.state, "stopped");
    assert.equal(s.store.forRun("resource", s.run.id)[0]!.state, "complete");
    assert.equal(
      s.store.forRun("evidence", s.run.id).at(-1)!.observation.status,
      404,
    );
  } finally {
    await s.close();
  }
});
test("secrets are removed before storage and redirects are not followed", async () => {
  const s = await setup();
  try {
    const e = await s.runner.executor.http(s.run, {
      url: "/api/secret",
      method: "GET",
      identity: "a",
    });
    assert.ok(!JSON.stringify(e).includes("must-not-appear"));
    assert.ok(!JSON.stringify(e).includes("private-test-token"));
    const r = await s.runner.executor.http(s.run, {
      url: "/redirect",
      method: "GET",
      identity: "a",
    });
    assert.equal(r.observation.status, 302);
    assert.ok(!s.target.requests.some((r) => r.path === "/outside"));
  } finally {
    await s.close();
  }
});
test("testing finishes honestly without mandatory discovery passes", async () => {
  const s = await setup();
  try {
    s.store.update("run", s.run.id, {
      snapshot: { ...s.run.snapshot, agent: { ...s.agent, mode: "coverage" } },
    });
    await s.runner.tool(s.run, "finish", {
      summary: "No qualifying bugs found in the tested login flow.",
    });
    assert.equal(s.run.completionRequested, true);
    assert.equal(s.store.forRun("finding", s.run.id).length, 0);
    assert.equal(s.run.cleanPasses, undefined);
  } finally {
    await s.close();
  }
});
test("browser login records actual responses and blocks out-of-scope navigation", async () => {
  const s = await setup();
  s.store.update("run", s.run.id, {
    snapshot: {
      ...s.run.snapshot,
      agent: { ...s.agent, strictBrowserScope: true },
    },
  });
  try {
    const browser = s.runner.executor;
    await browser.browserAction(s.run, {
      identity: "browser",
      action: "navigate",
      url: "/login",
    });
    await browser.browserAction(s.run, {
      identity: "browser",
      action: "fill",
      selector: "#email",
      value: "invalid@example.test",
    });
    await browser.browserAction(s.run, {
      identity: "browser",
      action: "fill",
      selector: "#password",
      value: "{{secret:password}}",
    });
    await browser.browserAction(s.run, {
      identity: "browser",
      action: "click",
      selector: "button",
    });
    const { page } = await browser.page(s.run, "browser");
    await page.getByText("Invalid credentials (HTTP 200)").waitFor();
    const rejectedAsset = page.waitForEvent("requestfailed", {
      predicate: (request) => request.url().endsWith("/outside"),
    });
    await page.evaluate(() => {
      const image = new Image();
      image.src = "/outside";
      document.body.append(image);
    });
    await rejectedAsset;
    const evidence = s.store.forRun("evidence", s.run.id);
    assert.ok(
      evidence.some(
        (e) =>
          e.kind === "browser_network" &&
          e.observation.status === 200 &&
          String(e.observation.url).endsWith("/api/login"),
      ),
    );
    await assert.rejects(
      browser.browserAction(s.run, {
        identity: "browser",
        action: "navigate",
        url: "/outside",
      }),
      /Outside scope/,
    );
    assert.ok(!s.target.requests.some((r) => r.path === "/outside"));
  } finally {
    await s.close();
  }
});
test("control server rejects cross-origin writes and saves valid assignments", async () => {
  const directory = await mkdtemp(join(tmpdir(), "lux-server-"));
  const app = await createLux({ directory, worker: false, port: 0 });
  const previousOrigin = process.env.APP_ORIGIN;
  try {
    const state = (await fetch(app.origin + "/api/state").then((r) =>
      r.json(),
    )) as { csrf: string; model: string };
    assert.equal(state.model, MODEL);
    const denied = await fetch(app.origin + "/api/projects", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: "https://evil.test",
        "X-Lux-Csrf": state.csrf,
      },
      body: "{}",
    });
    assert.equal(denied.status, 403);
    const created = await fetch(app.origin + "/api/projects", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Lux-Csrf": state.csrf },
      body: JSON.stringify({ name: "App", origin: "https://example.test" }),
    });
    assert.equal(created.status, 201);
    const project = (await created.json()) as { id: string };
    process.env.APP_ORIGIN = app.origin;
    const luxProject = app.store.insert(
      "project",
      projectSchema.parse({ origin: app.origin, allowLocal: true }),
    );
    const luxAgent = app.store.insert(
      "agent",
      agentSchema.parse({
        mode: "first",
        projectId: luxProject.id,
        name: "Lux test",
        task: "Check Lux.",
      }),
    );
    await app.runner.startRun(luxAgent.id);
    const agentInput = {
      projectId: project.id,
      name: "Other test",
      task: "Check another site.",
    };
    const postAgent = (input: object) =>
      fetch(app.origin + "/api/agents", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Lux-Csrf": state.csrf,
        },
        body: JSON.stringify(input),
      });
    assert.equal(
      (await postAgent({ ...agentInput, intervalMinutes: 60 })).status,
      409,
    );
    const other = await postAgent(agentInput);
    assert.equal(other.status, 201);
    const otherAgent = (await other.json()) as { id: string };
    assert.equal(
      (
        await fetch(app.origin + `/api/agents/${otherAgent.id}/runs`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-Lux-Csrf": state.csrf,
          },
        })
      ).status,
      409,
    );
  } finally {
    if (previousOrigin === undefined) delete process.env.APP_ORIGIN;
    else process.env.APP_ORIGIN = previousOrigin;
    await app.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("guided setup is atomic and reports exact invalid fields", async () => {
  const directory = await mkdtemp(join(tmpdir(), "lux-setup-"));
  const target = await createTarget();
  const app = await createLux({ directory, worker: false, port: 0 });
  try {
    const state = (await fetch(app.origin + "/api/state").then((response) =>
      response.json(),
    )) as { csrf: string };
    const request = (agentPath?: string) =>
      fetch(app.origin + "/api/setup", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Lux-Csrf": state.csrf,
        },
        body: JSON.stringify({
          project: { origin: target.origin, allowLocal: true },
          agent: {
            name: "Guided agent",
            task: "Check the page.",
            ...(agentPath === undefined
              ? {}
              : { rules: [{ path: agentPath, methods: ["GET"] }] }),
          },
        }),
      });
    const invalid = await request("bad");
    assert.equal(invalid.status, 400);
    assert.match((await invalid.json()).error, /agent\.rules\.0\.path/);
    assert.equal(app.store.list("project").length, 0);
    const created = await request();
    assert.equal(created.status, 201);
    const result = await created.json();
    assert.equal(result.agent.projectId, result.project.id);
    assert(isDefaultScope(result.agent.rules));
    assert.equal(result.project.name, target.origin);
    const duplicate = await fetch(app.origin + "/api/projects", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Lux-Csrf": state.csrf,
      },
      body: JSON.stringify({ origin: target.origin, allowLocal: true }),
    });
    assert.equal(duplicate.status, 409);
    assert.equal(
      (await duplicate.json()).error,
      "A project already exists for this application URL.",
    );
    assert.equal(app.store.list("project").length, 1);
    const sameName = await fetch(app.origin + "/api/projects", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Lux-Csrf": state.csrf,
      },
      body: JSON.stringify({
        name: target.origin,
        origin: "https://other.example.test",
      }),
    });
    assert.equal(sameName.status, 201);
    assert.equal((await sameName.json()).name, `${target.origin} (2)`);
    const checked = await fetch(
      `${app.origin}/api/agents/${result.agent.id}/preflight`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Lux-Csrf": state.csrf,
        },
        body: "{}",
      },
    );
    assert.equal(checked.status, 200);
    assert.equal(
      (await checked.json()).checks.find(
        (check: { label: string }) => check.label === "Target access",
      ).status,
      "pass",
    );
  } finally {
    await app.close();
    await target.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("mixed browser and HTTP evidence verifies the same failure without treating missing fields as errors", async () => {
  const s = await setup();
  try {
    const response = await s.runner.executor.http(s.run, {
      url: "/api/login",
      method: "POST",
      body: "{}",
      identity: "a",
    });
    const browserEvidence = s.store.insert("evidence", {
      runId: s.run.id,
      phase: "explore",
      kind: "browser",
      action: { url: "/login" },
      observation: { url: s.target.origin + "/login", body: "Sign in" },
      contextId: "browser",
    });
    await recordCoverage(s, [browserEvidence, response]);
    await s.runner.tool(s.run, "candidate", {
      ...candidate(response),
      evidenceIds: [browserEvidence.id, response.id],
    });
    s.store.update("run", s.run.id, { phase: "verify", state: "verifying" });
    const fresh = await s.runner.executor.http(s.run, {
      url: "/api/login",
      method: "POST",
      body: "{}",
      identity: "a",
    });
    const network = s.store.insert("evidence", {
      ...fresh,
      kind: "browser_network",
    });
    await s.runner.tool(s.run, "verdict", {
      decision: "confirmed",
      knownFindingsRevision: (await s.store.knownFindings(s.run.id, {}))
        .revision,
      explanation:
        "Fresh request verifies the same invalid-login status failure.",
      actual: "The fresh request returned HTTP 200.",
      steps: "Send invalid credentials from a fresh identity.",
      evidenceIds: [browserEvidence.id, network.id],
    });
    assert.equal(s.store.forRun("finding", s.run.id)[0]!.status, "confirmed");
  } finally {
    await s.close();
  }
});
test("a connection lost after a write blocks retry and preserves cleanup", async () => {
  const s = await setup();
  try {
    s.store.update("run", s.run.id, {
      snapshot: {
        ...s.run.snapshot,
        agent: {
          ...s.agent,
          rules: [
            ...s.agent.rules,
            {
              path: "/api/uncertain",
              methods: ["POST"],
              purpose: "test",
              effect: "resource",
            },
          ],
        },
      },
    });
    await assert.rejects(
      s.runner.tool(s.run, "http_request", {
        url: "/api/uncertain",
        method: "POST",
        identity: "a",
        cleanup: {
          label: "Uncertain write",
          method: "DELETE",
          url: "/api/accounts/uncertain",
          verifyUrl: "/api/accounts/uncertain",
          absentStatus: 404,
          identity: "a",
        },
      }),
    );
    assert.equal(s.run.state, "blocked");
    assert.equal(s.run.uncertainWrite, true);
    await assert.rejects(
      s.runner.control(s.run.id, "resume"),
      /unknown result/,
    );
    await s.runner.control(s.run.id, "stop");
    await s.runner.step(s.run.id);
    assert.equal(s.target.accounts.size, 0);
    assert.equal(s.run.state, "stopped");
  } finally {
    await s.close();
  }
});
test("worker restart pauses saved work and leases exclude another worker", async () => {
  const s = await setup();
  let recovered: Runner | undefined;
  try {
    assert.equal(s.store.claim("first"), true);
    assert.equal(s.store.claim("second"), false);
    s.store.release("first");
    recovered = new Runner(s.store, s.api);
    await recovered.begin();
    while (recovered.busy.size)
      await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(s.run.state, "paused");
    assert.equal(s.run.sessionId, "explorer");
    assert.ok(
      s.store
        .forRun("event", s.run.id)
        .some((e) => e.message.includes("Worker restarted")),
    );
  } finally {
    await recovered?.close();
    await s.close();
  }
});
test("real MCP client enforces the per-agent tool list", async () => {
  const s = await setup();
  const called: string[] = [];
  const server = createServer(async (req, res) => {
    if (req.method !== "POST") {
      res.writeHead(405);
      res.end();
      return;
    }
    let body = "";
    for await (const c of req) body += c;
    const input = JSON.parse(body) as {
      id?: number;
      method: string;
      params?: { name: string };
    };
    if (input.id === undefined) {
      res.writeHead(202);
      res.end();
      return;
    }
    let result: unknown;
    if (input.method === "initialize")
      result = {
        protocolVersion: "2025-03-26",
        capabilities: { tools: {} },
        serverInfo: { name: "test", version: "1" },
      };
    else if (input.method === "tools/list")
      result = {
        tools: ["inspect", "delete_all"].map((name) => ({
          name,
          inputSchema: { type: "object" },
        })),
      };
    else {
      called.push(input.params!.name);
      result = { content: [{ type: "text", text: "Service is ready" }] };
    }
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ jsonrpc: "2.0", id: input.id, result }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    s.store.update("run", s.run.id, {
      snapshot: {
        agent: { ...s.agent, mcpTools: ["logs/inspect"] },
        project: {
          ...s.project,
          mcps: [
            {
              name: "logs",
              url: `http://127.0.0.1:${address.port}/mcp`,
              tools: ["inspect", "delete_all"],
              readOnlyTools: ["inspect"],
            },
          ],
        },
      },
    });
    const discovered = (await s.runner.tool(s.run, "mcp", {
      connection: "logs",
    })) as Evidence;
    assert.ok(!String(discovered.observation.body).includes("delete_all"));
    await assert.rejects(
      s.runner.tool(s.run, "mcp", { connection: "logs", tool: "delete_all" }),
      /agent’s scope/,
    );
    const result = (await s.runner.tool(s.run, "mcp", {
      connection: "logs",
      tool: "inspect",
    })) as Evidence;
    assert.ok(result.observation.body?.includes("Service is ready"));
    assert.deepEqual(called, ["inspect"]);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await s.close();
  }
});

test("a concurrent Stop cannot be overwritten by Resume", async () => {
  const s = await setup();
  try {
    s.store.update("run", s.run.id, { state: "paused", remainingMs: 60000 });
    let release!: () => void;
    let started!: () => void;
    const sending = new Promise<void>((resolve) => {
      started = resolve;
    });
    s.api.message = async () =>
      new Promise<void>((resolve) => {
        release = resolve;
        started();
      });
    const resuming = s.runner.control(s.run.id, "resume");
    await sending;
    await s.runner.control(s.run.id, "stop");
    release();
    await resuming;
    assert.equal(s.run.state, "stopping");
  } finally {
    await s.close();
  }
});

test("Resume ignores the old terminal turn but detects a new incomplete finish", async () => {
  const s = await setup();
  try {
    let turn = { id: "old", status: "cancelled" } as NonNullable<
      Awaited<ReturnType<AgentsAPI["latestTurn"]>>
    >;
    s.api.latestTurn = async () => turn;
    s.store.update("run", s.run.id, {
      state: "paused",
      remainingMs: 60000,
      snapshot: { ...s.run.snapshot, agent: { ...s.agent, mode: "coverage" } },
    });
    await s.runner.control(s.run.id, "resume");
    await s.runner.step(s.run.id);
    assert.equal(s.run.state, "running");
    turn = { ...turn, id: "new", status: "queued" };
    await s.runner.step(s.run.id);
    assert.equal(s.run.state, "running");
    turn = { ...turn, status: "completed" };
    await s.runner.step(s.run.id);
    assert.equal(s.run.state, "blocked");
    await s.runner.control(s.run.id, "resume");
    await s.runner.step(s.run.id);
    assert.equal(s.run.state, "running");
    const deadline = s.run.deadline;
    s.store.update("run", s.run.id, { deadline: Date.now() - 1 });
    await s.runner.step(s.run.id);
    assert.equal(s.run.state, "stopping");
    assert.ok(deadline > Date.now());
  } finally {
    await s.close();
  }
});

test("Pause waits for provider cancellation and idle cannot overwrite Stop", async () => {
  const s = await setup();
  try {
    const idle = await s.api.retrieve("explorer");
    s.api.retrieve = async () => ({ ...idle, status: "in_progress" });
    await s.runner.control(s.run.id, "pause");
    await s.runner.step(s.run.id);
    assert.equal(s.run.state, "pausing");
    s.api.retrieve = async () => idle;
    await s.runner.step(s.run.id);
    assert.equal(s.run.state, "paused");
    await s.runner.control(s.run.id, "resume");
    s.api.latestTurn = async () => {
      await s.runner.control(s.run.id, "stop");
      return { id: "done", status: "completed" } as NonNullable<
        Awaited<ReturnType<AgentsAPI["latestTurn"]>>
      >;
    };
    await s.runner.step(s.run.id);
    assert.equal(s.run.state, "stopping");
  } finally {
    await s.close();
  }
});

test("pause during refused session creation stays paused; unknown creation still fails", async () => {
  const s = await setup();
  try {
    for (const known of [true, false]) {
      s.store.update("run", s.run.id, {
        sessionId: undefined,
        explorerSessionId: undefined,
        sessionCreating: false,
        state: "queued",
      });
      s.api.create = async () => {
        await s.runner.control(s.run.id, "pause");
        if (known) s.store.update("run", s.run.id, { sessionCreating: false });
        throw new Error("Session was not started or its outcome is unknown");
      };
      if (known) {
        await s.runner.step(s.run.id);
        await s.runner.step(s.run.id);
        assert.equal(s.run.state, "paused");
      } else {
        await assert.rejects(s.runner.step(s.run.id), /outcome is unknown/);
        assert.equal(s.run.sessionCreating, true);
      }
    }
  } finally {
    await s.close();
  }
});

test("rejected session creation does not leave an unrecoverable unknown session", async () => {
  const s = await setup();
  try {
    s.store.update("run", s.run.id, {
      sessionId: undefined,
      explorerSessionId: undefined,
      state: "queued",
    });
    s.api.create = async () => {
      throw new APIError(401, {}, "Invalid key", new Headers());
    };
    await assert.rejects(s.runner.step(s.run.id), { status: 401 });
    assert.equal(s.run.sessionCreating, false);
    await s.runner.control(s.run.id, "stop");
    await s.runner.step(s.run.id);
    assert.equal(s.run.state, "stopped");
  } finally {
    await s.close();
  }
});

test("lost identity cannot turn an unauthenticated absence response into cleanup proof", async () => {
  const s = await setup();
  try {
    await s.runner.tool(s.run, "http_request", {
      url: "/api/accounts",
      method: "POST",
      body: '{"id":"retained"}',
      identity: "a",
      cleanup: {
        label: "Retained account",
        method: "DELETE",
        url: "/api/accounts/retained",
        verifyUrl: "/api/accounts/retained",
        absentStatus: 404,
        identity: "a",
      },
    });
    await s.runner.executor.closeRun(s.run.id);
    await s.runner.control(s.run.id, "stop");
    await s.runner.step(s.run.id);
    assert.equal(s.run.state, "blocked");
    assert.equal(s.target.accounts.size, 1);
    const resource = s.store.forRun("resource", s.run.id)[0]!;
    assert.equal(resource.state, "failed");
    assert.match(resource.error!, /identity was lost/);
  } finally {
    await s.close();
  }
});

// Failure cases: missing usage hides the cause, a failed session hides its turn,
// secrets escape, a billing rejection sends new input, or run limits change.
test("failed provider turns keep their cause without usage or new input", async () => {
  for (const status of ["idle", "failed"] as const) {
    const s = await setup();
    try {
      s.api.retrieve = async (id) =>
        ({
          id,
          agent: { model: MODEL },
          status,
          required_actions: [],
          usage: null,
        }) as unknown as Awaited<ReturnType<AgentsAPI["retrieve"]>>;
      s.api.latestTurn = async () =>
        ({
          id: "billing-rejected",
          status: "failed",
          usage: null,
          error: {
            code: "usage_limit_exceeded",
            message: "Billing limit reached. Bearer private-provider-key",
          },
        }) as NonNullable<Awaited<ReturnType<AgentsAPI["latestTurn"]>>>;
      s.api.message = async () =>
        assert.fail("A failed turn must not send more input");
      const deadline = s.run.deadline;
      await assert.rejects(s.runner.step(s.run.id), /usage_limit_exceeded/);
      assert.equal(s.run.state, "blocked");
      assert.match(s.run.error!, /usage_limit_exceeded: Billing limit reached/);
      assert(!s.run.error!.includes("private-provider-key"));
      assert.equal(s.run.actions, 0);
      assert.equal(s.run.deadline, deadline);
    } finally {
      await s.close();
    }
  }
});

test("recover undelivered tool calls once without resetting run limits", async () => {
  const s = await setup();
  try {
    let turn = {
      id: "rejected",
      status: "completed",
      inactiveToolTurn: true,
    } as NonNullable<Awaited<ReturnType<AgentsAPI["latestTurn"]>>>;
    s.api.latestTurn = async () => turn;
    const deadline = s.run.deadline;
    let messages = 0;
    s.api.message = async () => {
      messages++;
    };
    await s.runner.step(s.run.id);
    assert.equal(s.run.state, "running");
    assert.equal(s.run.sessionRecoveryAttempted, true);
    assert.equal(s.run.ignoredTurnId, "rejected");
    assert.equal(s.run.deadline, deadline);
    assert.equal(s.run.actions, 0);
    assert.equal(messages, 1);
    await s.runner.step(s.run.id);
    assert.equal(messages, 1);
    turn = { ...turn, id: "rejected-again" };
    await s.runner.step(s.run.id);
    assert.equal(s.run.state, "blocked");
    assert.match(s.run.error!, /OpenAI rejected tool delivery/);
    assert.equal(messages, 1);
  } finally {
    await s.close();
  }
});

test("transport recovery cannot repeat accepted calls or an uncertain message", async () => {
  for (const delivered of [true, false]) {
    const s = await setup();
    try {
      s.api.latestTurn = async () =>
        ({
          id: "rejected",
          status: "completed",
          inactiveToolTurn: true,
        }) as NonNullable<Awaited<ReturnType<AgentsAPI["latestTurn"]>>>;
      let messages = 0;
      s.api.message = async () => {
        messages++;
        throw new Error("Response lost");
      };
      if (delivered) {
        s.store.update("run", s.run.id, { toolCalls: 1 });
        await s.runner.step(s.run.id);
        assert.equal(s.run.state, "blocked");
        assert.equal(messages, 0);
      } else {
        await assert.rejects(s.runner.step(s.run.id), /Response lost/);
        assert.equal(s.run.sessionRecoveryAttempted, true);
        await s.runner.step(s.run.id);
        assert.equal(messages, 1);
      }
    } finally {
      await s.close();
    }
  }
});

test("browser dependencies load outside path rules without consuming actions; restrictions remain optional", async () => {
  const s = await setup();
  let scriptRequests = 0;
  const server = createServer((req, res) => {
    if (req.url === "/page" || req.url === "/page2") {
      res.setHeader("Content-Type", "text/html");
      res.end(
        `<html><body><a id="new-tab" target="_blank" href="/page2">New page</a><button id="tab">Change</button><p id="result">Loading</p><select id="choice"><option value="a">First</option><option value="b">Second</option></select><button id="copy" onclick="navigator.clipboard.writeText('copied text')">Copy</button><script src="/assets/app.js"></script></body></html>` +
          " ".repeat(2_100_000),
      );
    } else if (req.url === "/assets/app.js") {
      scriptRequests++;
      res.setHeader("Cache-Control", "public, max-age=3600");
      res.setHeader("Content-Type", "application/javascript");
      res.end(
        'document.querySelector("#result").textContent="Ready";document.querySelector("#tab").onclick=()=>document.querySelector("#result").textContent="Changed";',
      );
    } else {
      res.statusCode = 404;
      res.end();
    }
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const address = server.address();
  assert(address && typeof address !== "string");
  try {
    s.store.update("run", s.run.id, {
      snapshot: {
        project: { ...s.project, origin: `http://127.0.0.1:${address.port}` },
        agent: {
          ...s.agent,
          rules: [
            {
              path: "/page*",
              methods: ["GET"],
              effect: "resource",
              purpose: "test",
            },
          ],
        },
      },
    });
    const executor = s.runner.executor;
    const empty = await executor.browserAction(s.run, {
      identity: "empty",
      action: "inspect",
    });
    assert.equal(empty.observation.url, "about:blank");
    await executor.browserAction(s.run, {
      identity: "open",
      action: "navigate",
      url: "/page",
    });
    const { page } = await executor.page(s.run, "open");
    await page.locator("#result").filter({ hasText: "Ready" }).waitFor();
    assert.equal(
      s.run.actions,
      2,
      "Only explicit inspection and navigation actions count",
    );
    const e = await executor.browserAction(s.run, {
      identity: "open",
      action: "click",
      selector: "#tab",
    });
    assert.match(String(e.observation.body), /Changed/);
    s.store.insert("coverage", {
      runId: s.run.id,
      key: "page",
      description: "Interactive page",
      status: "passed",
      evidenceIds: [e.id],
    });
    await executor.browserAction(s.run, { identity: "open", action: "reload" });
    assert.equal(
      scriptRequests,
      1,
      "Reusable scripts are fetched once per identity",
    );
    await executor.browserAction(s.run, {
      identity: "open",
      action: "hover",
      selector: "#tab",
    });
    await executor.browserAction(s.run, {
      identity: "open",
      action: "select",
      selector: "#choice",
      value: "b",
    });
    assert.equal(await page.locator("#choice").inputValue(), "b");
    await executor.browserAction(s.run, {
      identity: "open",
      action: "click",
      selector: "#copy",
    });
    const clip = await executor.browserAction(s.run, {
      identity: "open",
      action: "clipboard",
    });
    assert.equal(clip.observation.clipboard, "copied text");
    const assertion = schemas.candidate.shape.assertion.parse({
      field: "clipboard",
      operator: "equals",
      value: "copied text",
    });
    assert(canAssert(clip, assertion));
    assert(checkAssertion(clip, assertion));
    assert(
      !canAssert(
        {
          ...clip,
          observation: { ...clip.observation, clipboard: "[redacted]" },
        },
        assertion,
      ),
    );
    const controls = clip.observation.controls as {
      selector: string;
      tag: string;
      options?: { value: string }[];
    }[];
    for (const control of controls)
      assert.equal(await page.locator(control.selector).count(), 1);
    assert.deepEqual(
      controls.find((c) => c.tag === "select")?.options?.map((o) => o.value),
      ["a", "b"],
    );
    const popup = await executor.browserAction(s.run, {
      identity: "open",
      action: "click",
      selector: "#new-tab",
    });
    assert(String(popup.observation.url).endsWith("/page2"));
    assert.equal((popup.observation.tabs as unknown[]).length, 2);
    const original = await executor.browserAction(s.run, {
      identity: "open",
      action: "tab",
      value: "0",
    });
    assert(String(original.observation.url).endsWith("/page"));
    await executor.browserAction(s.run, {
      identity: "open",
      action: "tab",
      value: "1",
    });
    await executor.browserAction(s.run, {
      identity: "open",
      action: "close_tab",
    });
    const resized = await executor.browserAction(s.run, {
      identity: "open",
      action: "resize",
      width: 390,
      height: 844,
    });
    assert.deepEqual(resized.observation.viewport, { width: 390, height: 844 });
    await assert.rejects(
      executor.browserAction(s.run, {
        identity: "open",
        action: "resize",
        width: 0,
        height: 844,
      }),
      /Viewport/,
    );
    await assert.rejects(
      executor
        .guard(s.run, "http://127.0.0.2/asset.js", "GET", false, true)
        .then((url) => safeRequest(url, { allowLocal: false })),
      /Private network/,
    );
    s.store.update("run", s.run.id, {
      snapshot: {
        ...s.run.snapshot,
        agent: { ...s.run.snapshot.agent, strictBrowserScope: true },
      },
    });
    await executor.browserAction(s.run, {
      identity: "strict",
      action: "navigate",
      url: "/page",
    });
    const strict = await executor.page(s.run, "strict");
    assert.equal(await strict.page.locator("#result").innerText(), "Loading");
    assert(
      s.store
        .forRun("event", s.run.id)
        .some(
          (e) =>
            e.message.includes("Outside scope:") &&
            e.message.includes("/assets/app.js"),
        ),
    );
    const defaults = agentSchema.parse({
      mode: "first",
      projectId: s.project.id,
      name: "Default",
      task: "Test",
    });
    assert.equal(defaults.requireCleanup, false);
    assert.equal(defaults.strictBrowserScope, false);
    s.store.update("run", s.run.id, {
      snapshot: { project: s.project, agent: { ...s.agent, ...defaults } },
    });
    const accessibility = await executor.browserAction(s.run, {
      identity: "open",
      action: "accessibility",
      selector: "#choice",
    });
    assert.match(String(accessibility.observation.body), /combobox/);
    assert.match(String(accessibility.observation.body), /option "First"/);
    assert.equal(
      canAssert(accessibility, {
        field: "body",
        operator: "contains",
        value: "combobox",
      }),
      true,
    );
    const write = await executor.http(s.run, {
      url: "/api/accounts",
      method: "POST",
      body: JSON.stringify({ id: "optional-cleanup" }),
      identity: "write",
    });
    assert.equal(write.observation.status, 201);
    await executor.http(s.run, {
      url: "/api/accounts/optional-cleanup",
      method: "DELETE",
      identity: "write",
    });
  } finally {
    await s.close();
    await new Promise<void>((r) => server.close(() => r()));
  }
});

test("first-bug mode accepts an honest no-finding result", async () => {
  const s = await setup();
  try {
    const result = await s.runner.tool(s.run, "finish", {
      summary: "No confirmed defects found",
      discoveryComplete: true,
    });
    assert.match(JSON.stringify(result), /Testing finished/);
    assert.equal(s.run.completionRequested, true);
    assert.equal(s.run.state, "running");
  } finally {
    await s.close();
  }
});

test("first-bug mode can report lost access after useful checks pass", async () => {
  const s = await setup();
  try {
    const evidence = await s.runner.executor.http(s.run, {
      url: "/api/correct/login",
      method: "POST",
      body: "{}",
      identity: "control",
    });
    await s.runner.tool(s.run, "coverage", {
      key: "control",
      description: "Correct invalid-login response",
      status: "passed",
      evidenceIds: [evidence.id],
    });
    await s.runner.tool(s.run, "report_blocker", {
      reason: "The account cannot sign in. No other useful testing remains.",
    });
    assert.equal(s.run.state, "pausing");
    assert.match(s.run.error!, /cannot sign in/);
  } finally {
    await s.close();
  }
});

test("an incomplete idle turn does not trigger more paid investigation", async () => {
  const s = await setup();
  try {
    let messages = 0;
    s.api.latestTurn = async () =>
      ({ id: "finished", status: "completed" }) as NonNullable<
        Awaited<ReturnType<AgentsAPI["latestTurn"]>>
      >;
    s.api.message = async () => {
      messages++;
    };
    const deadline = s.run.deadline;
    await s.runner.step(s.run.id);
    assert.equal(messages, 0);
    assert.equal(s.run.state, "blocked");
    assert.equal(s.run.deadline, deadline);
  } finally {
    await s.close();
  }
});
test("public dependency headers omit credentials and private referrer paths", () => {
  const headers = {
    authorization: "Bearer private",
    cookie: "private=session",
    referer: "https://docs.example/private?token=secret",
    accept: "text/html",
  };
  stripDependencyCredentials(headers);
  assert.deepEqual(headers, {
    referer: "https://docs.example/",
    accept: "text/html",
  });
});

test("same-origin out-of-scope background browser requests omit cookies and ignore Set-Cookie", async () => {
  const s = await setup();
  let secretRequestCookie: string | undefined = "sentinel";
  let nextPublicCookie: string | undefined;
  const server = createServer((req, res) => {
    if (req.url === "/public/login") {
      res.setHeader(
        "Set-Cookie",
        "session=top-secret-cookie; Path=/; HttpOnly",
      );
      res.setHeader("Content-Type", "text/html");
      res.end("<h1>Logged in</h1>");
    } else if (req.url === "/public/index") {
      nextPublicCookie = req.headers.cookie;
      res.setHeader("Content-Type", "text/html");
      res.end(
        `<!doctype html><html><body><div id="out">loading</div><script>
          fetch('/admin/secrets', { credentials: 'include' })
            .then(r => r.text())
            .then(t => {
              document.getElementById('out').textContent = t;
              const d = document.createElement('div'); d.id = 'done'; d.textContent = 'done'; document.body.appendChild(d);
            });
        </script></body></html>`,
      );
    } else if (req.url === "/admin/secrets") {
      secretRequestCookie = req.headers.cookie;
      res.setHeader("Set-Cookie", "injected=bad; Path=/");
      if (req.headers.cookie) {
        res.statusCode = 200;
        res.end("TOP_SECRET_DATA");
      } else {
        res.statusCode = 401;
        res.end("unauthorized");
      }
    } else {
      res.statusCode = 404;
      res.end();
    }
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const address = server.address();
  assert(address && typeof address !== "string");
  try {
    s.store.update("run", s.run.id, {
      snapshot: {
        project: { ...s.project, origin: `http://127.0.0.1:${address.port}` },
        agent: {
          ...s.agent,
          rules: [
            {
              path: "/public/*",
              methods: ["GET"],
              effect: "resource",
              purpose: "test",
            },
          ],
        },
      },
    });
    const executor = s.runner.executor;
    await executor.browserAction(s.run, {
      identity: "customer",
      action: "navigate",
      url: "/public/login",
    });
    await executor.browserAction(s.run, {
      identity: "customer",
      action: "navigate",
      url: "/public/index",
    });
    const waited = await executor.browserAction(s.run, {
      identity: "customer",
      action: "wait",
      selector: "#done",
    });
    assert.equal(secretRequestCookie, undefined);
    assert.match(String(waited.observation.body), /unauthorized/);
    assert.doesNotMatch(String(waited.observation.body), /TOP_SECRET_DATA/);
    // Verify injected Set-Cookie from out-of-scope response was not applied.
    await executor.browserAction(s.run, {
      identity: "customer",
      action: "navigate",
      url: "/public/index",
    });
    assert.equal(nextPublicCookie, "session=top-secret-cookie");
  } finally {
    await new Promise<void>((r) => server.close(() => r()));
    await s.close();
  }
});

test("findings retain complete evidence without coverage bookkeeping", async () => {
  const s = await setup();
  try {
    const evidence = await s.runner.executor.http(s.run, {
      url: "/api/login",
      method: "POST",
      body: "{}",
      identity: "customer",
    });
    await assert.rejects(
      s.runner.tool(s.run, "candidate", {
        ...candidate(evidence),
        evidenceIds: [randomUUID()],
      }),
    );
    const finding = (await s.runner.tool(
      s.run,
      "candidate",
      candidate(evidence),
    )) as import("../src/domain.ts").Finding;
    assert.equal(finding.title, candidate(evidence).title);
    assert.equal(finding.expected, "HTTP 401");
    assert.equal(finding.actual, "HTTP 200");
    assert.deepEqual(finding.evidenceIds, [evidence.id]);
    assert.equal(s.store.forRun("coverage", s.run.id).length, 0);
    assert.equal(s.store.get("evidence", evidence.id).observation.status, 200);
    await mkdir("test-results", { recursive: true });
    await writeFile(
      "test-results/findings-without-checklists.json",
      JSON.stringify(
        {
          command: "node --test test/core.test.ts",
          finding,
          evidence,
          coverageRows: 0,
        },
        null,
        2,
      ),
    );
  } finally {
    await s.close();
  }
});
