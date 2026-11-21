import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store } from "./sqlite-store.ts";
import { Runner } from "../src/runner.ts";
import { agentSchema, projectSchema } from "../src/domain.ts";
import { softwarePlanSchema, softwareSurface } from "../src/software-plan.ts";
import { referenceUrls } from "../src/quickstart.ts";
import { toolDefinitions } from "../src/tools.ts";

const plan = softwarePlanSchema.parse({
  packages: [{ name: "@stripe/cli", version: "1.51.1" }],
  setup: [{ program: "stripe", args: ["plugin", "install", "directory"] }],
  commands: [
    {
      program: "stripe",
      prefix: ["directory", "search"],
      purpose: "Search the directory",
    },
  ],
  credentials: [],
});

test("software plans require pinned packages and bounded commands", () => {
  assert.throws(() =>
    softwarePlanSchema.parse({
      ...plan,
      packages: [{ name: "@stripe/cli", version: "latest" }],
    }),
  );
  assert.throws(() =>
    softwarePlanSchema.parse({
      ...plan,
      setup: [{ program: "../sh", args: [] }],
    }),
  );
  assert.throws(() =>
    softwarePlanSchema.parse({
      ...plan,
      commands: [{ program: "stripe", prefix: [], purpose: "Everything" }],
    }),
  );
  assert.equal(
    softwareSurface(plan, "stripe", ["directory", "search", "browserbase"]),
    "command://stripe/directory/search",
  );
  assert.equal(
    softwareSurface(plan, "stripe", ["provision", "browserbase"]),
    "",
  );
  assert.deepEqual(
    referenceUrls(
      "Find a bug https://docs.stripe.com/directory, then inspect https://stripe.com.",
    ),
    ["https://docs.stripe.com/directory", "https://stripe.com"],
  );
  const computer = toolDefinitions("explore", false, plan).find(
    (tool) => "name" in tool && tool.name === "computer",
  );
  assert(computer && "parameters" in computer && "description" in computer);
  assert.deepEqual(
    (computer.parameters as { properties: { command: { enum: number[] } } })
      .properties.command.enum,
    [0],
  );
  assert.match(computer.description, /0: stripe directory search/);
  const coverage = toolDefinitions("explore", false, plan).find(
    (tool) => "name" in tool && tool.name === "coverage",
  );
  assert(coverage && "parameters" in coverage);
  assert.deepEqual(
    (
      coverage.parameters as {
        properties: { status: { enum: string[] } };
      }
    ).properties.status.enum,
    ["planned", "passed", "blocked"],
  );
  const verdict = toolDefinitions("verify", false, plan).find(
    (tool) => "name" in tool && tool.name === "verdict",
  );
  assert(verdict && "parameters" in verdict && "description" in verdict);
  const verdictProperties = (
    verdict.parameters as { properties: Record<string, unknown> }
  ).properties;
  assert(verdictProperties.actual);
  assert(verdictProperties.steps);
  assert.match(verdict.description, /replace the candidate text/);
});

test("approved software command records evidence and rejects other commands", async () => {
  const directory = await mkdtemp(join(tmpdir(), "lux-software-test-"));
  const store = new Store(directory);
  const runner = new Runner(store);
  try {
    const project = store.insert(
      "project",
      projectSchema.parse({
        origin: "https://docs.stripe.com",
        references: ["https://docs.stripe.com/directory"],
      }),
    );
    const agent = store.insert(
      "agent",
      agentSchema.parse({
        mode: "first",
        projectId: project.id,
        name: "Directory",
        task: "Find a bug in Stripe Directory",
        rules: [{ path: "/*", methods: ["GET"], purpose: "support" }],
        software: plan,
      }),
    );
    const created = await runner.startRun(agent.id);
    const run = store.update("run", created.id, {
      state: "running",
      sessionId: "explorer",
      explorerSessionId: "explorer",
    });
    runner.executor.software.run = async () => ({ code: 0, output: "[]" });
    await assert.rejects(
      runner.tool(run, "computer", {
        command: 2,
        args: ["browserbase"],
        identity: "customer",
      }),
      /outside the approved software plan/,
    );
    const evidence = (await runner.tool(run, "computer", {
      command: 0,
      args: ["browserbase", "--mcp-supported", "--format", "json"],
      identity: "customer",
    })) as {
      id: string;
      observation: { url: string; body: string; exitCode: number };
    };
    assert.equal(evidence.observation.url, "command://stripe/directory/search");
    assert.equal(evidence.observation.body, "[]");
    assert.equal(evidence.observation.exitCode, 0);
    await runner.tool(run, "coverage", {
      key: "mcp-filter",
      description: "Search for an MCP-capable provider",
      status: "planned",
      evidenceIds: [evidence.id],
    });
    const finding = (await runner.tool(run, "candidate", {
      title: "MCP filter omits Browserbase",
      severity: "medium",
      surface: "Stripe Directory CLI",
      expected: "Browserbase is in results",
      basis: "The Directory documentation lists Browserbase with MCP support.",
      actual: "The filtered search returns an empty JSON array.",
      steps: "Search for browserbase with the MCP filter.",
      evidenceIds: [evidence.id],
      assertion: { field: "body", operator: "contains", value: "Browserbase" },
    })) as { id: string; status: string };
    assert.equal(finding.status, "candidate");
    const verifying = store.update("run", run.id, {
      phase: "verify",
      state: "verifying",
      sessionId: "verifier",
      candidateId: finding.id,
    });
    const replay = (await runner.tool(verifying, "computer", {
      command: 0,
      args: ["browserbase", "--mcp-supported", "--format", "json"],
      identity: "verifier",
    })) as { id: string };
    await runner.tool(verifying, "known_findings", {
      surface: evidence.observation.url,
      query: finding.status,
    });
    const confirmed = (await runner.tool(store.get("run", run.id), "verdict", {
      decision: "confirmed",
      explanation:
        "A fresh search in a separate context returned no matching provider.",
      actual: "The fresh search returned an empty JSON array.",
      steps: "Run the approved Directory search again with the MCP filter.",
      evidenceIds: [replay.id],
      knownFindingsRevision: 0,
    })) as { status: string };
    assert.equal(confirmed.status, "confirmed");
  } finally {
    await runner.close();
    store.close();
    await rm(directory, { recursive: true, force: true });
  }
});
