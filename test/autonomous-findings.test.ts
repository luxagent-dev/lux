// Reports must contain user impact, a concrete suggested fix and reproduction
// evidence. Persistence must be atomic, private, repeatable, and target-bound.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store } from "./sqlite-store.ts";
import { Runner } from "../src/runner.ts";
import { agentSchema, projectSchema } from "../src/domain.ts";
import {
  autonomousReportSchema,
  saveAutonomousFindings,
} from "../src/autonomous-findings.ts";

const bug = {
  title: "Saving an address discards the apartment number",
  surface: "https://example.com/addresses",
  impact: "Customers cannot save a complete delivery address.",
  expected: "The saved address retains apartment 4B after reload.",
  actual: "The apartment number is empty after reload.",
  steps:
    "Create a disposable address with apartment 4B. Save and reload. Repeat with a second address.",
  suggestedFix:
    "Include the apartment field when saving and loading an address.",
  evidence:
    "Both saved addresses omitted apartment 4B after reload; the save response omitted the apartment field.",
};

test("the report contract requires actionable facts without a mandatory checklist", () => {
  assert.equal(
    autonomousReportSchema.parse({ findings: [], blockers: [] }).findings
      .length,
    0,
  );
  assert.equal(
    autonomousReportSchema.parse({ findings: [bug], blockers: [] }).findings[0]!
      .suggestedFix,
    bug.suggestedFix,
  );
  for (const field of [
    "impact",
    "suggestedFix",
    "evidence",
    "steps",
    "expected",
    "actual",
  ])
    assert.throws(() =>
      autonomousReportSchema.parse({
        findings: [{ ...bug, [field]: "" }],
        blockers: [],
      }),
    );
});

test("a completed autonomous report persists once and rejects unrelated targets", async () => {
  const directory = await mkdtemp(join(tmpdir(), "lux-autonomous-report-"));
  const store = new Store(directory);
  try {
    const project = store.insert(
      "project",
      projectSchema.parse({ origin: "https://example.com" }),
    );
    const agent = store.insert(
      "agent",
      agentSchema.parse({ projectId: project.id, mode: "vanilla" }),
    );
    const run = await new Runner(store).startRun(agent.id);
    const report = JSON.stringify({ findings: [bug], blockers: [] });
    const first = await saveAutonomousFindings(store, run, report, [
      "private-password",
    ]);
    assert.equal(first.length, 1);
    assert.equal(first[0]!.suggestedFix, bug.suggestedFix);
    assert.equal(first[0]!.impact, bug.impact);
    assert.equal(first[0]!.status, "suspected");
    assert.equal(first[0]!.verification, "Reproduced by the testing agent.");
    const evidence = store.get("evidence", first[0]!.evidenceIds[0]!);
    assert.equal(evidence.kind, "agent_report");
    assert.equal(evidence.observation.body, bug.evidence);
    await saveAutonomousFindings(store, run, report, []);
    assert.equal(store.forRun("finding", run.id).length, 1);
    const bad = JSON.stringify({
      findings: [bug, { ...bug, surface: "https://unrelated.test" }],
      blockers: [],
    });
    await assert.rejects(saveAutonomousFindings(store, run, bad, []));
    assert.equal(store.forRun("finding", run.id).length, 1);
    await saveAutonomousFindings(
      store,
      run,
      JSON.stringify({
        findings: [
          {
            ...bug,
            title: "private-password is visible",
            actual: "private-password is displayed",
          },
        ],
        blockers: [],
      }),
      ["private-password"],
    );
    assert.equal(store.forRun("finding", run.id).length, 2);
    assert(
      !JSON.stringify(store.forRun("finding", run.id)).includes(
        "private-password",
      ),
    );
  } finally {
    store.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("native reports accept only selected MCP tools and approved software commands", async () => {
  const directory = await mkdtemp(join(tmpdir(), "lux-native-surfaces-"));
  const store = new Store(directory);
  try {
    const project = store.insert(
      "project",
      projectSchema.parse({
        origin: "https://example.com",
        mcps: [
          { name: "service", url: "https://example.com/mcp", tools: ["read"] },
        ],
      }),
    );
    const agent = store.insert(
      "agent",
      agentSchema.parse({
        projectId: project.id,
        mcpTools: ["service/read"],
        software: {
          packages: [{ name: "example", version: "1.0.0" }],
          setup: [],
          commands: [
            { program: "example", prefix: ["read"], purpose: "Read records" },
          ],
          credentials: [],
        },
      }),
    );
    const run = await new Runner(store).startRun(agent.id);
    for (const surface of ["mcp:service/read", "command://example/read"])
      assert.equal(
        (
          await saveAutonomousFindings(
            store,
            run,
            JSON.stringify({ findings: [{ ...bug, surface }], blockers: [] }),
            [],
          )
        ).length,
        1,
      );
    for (const surface of ["mcp:service/write", "command://example/delete"])
      await assert.rejects(
        saveAutonomousFindings(
          store,
          run,
          JSON.stringify({ findings: [{ ...bug, surface }], blockers: [] }),
          [],
        ),
      );
  } finally {
    store.close();
    await rm(directory, { recursive: true, force: true });
  }
});
