import * as z from "zod";
// Reports must contain user impact, a concrete suggested fix and reproduction
// evidence. Persistence must be atomic, private, repeatable, and target-bound.
import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm, mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { findingResolutions } from "../src/fix-check.ts";
import { Store } from "./sqlite-store.ts";
import { Runner } from "../src/runner.ts";
import { agentReportProblem } from "../src/agent-report.ts";
import { agentSchema, projectSchema } from "../src/domain.ts";
import {
  autonomousReportSchema,
  huntReportSchema,
  investigationReportSchema,
  parseAutonomousReport,
  saveAutonomousFindings,
} from "../src/autonomous-findings.ts";

const bug = {
  severity: "high",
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

// Formatting must not bypass JSON syntax or strict report validation. Agents
// often explain a report after its JSON block; that prose is not the report.
// They also show command output in blocks of their own, or write the report
// without a block and add notes below it. Reject JSON inside a sentence, a second
// report, a report that is cut off, unsupported languages and extra fields.
test("report parsing accepts one JSON fence and preserves strict validation", () => {
  const json = JSON.stringify({ findings: [bug], blockers: [] });
  const expected = autonomousReportSchema.parse(JSON.parse(json));
  for (const answer of [
    json,
    `  ${json}\n`,
    `\`\`\`json\n${json}\n\`\`\``,
    `\`\`\`\n${json}\n\`\`\``,
    `Report:\n\`\`\`json\n${json}\n\`\`\``,
    `\`\`\`json\n${json}\n\`\`\`\nDone`,
    `\`\`\`json\n${json}\n\`\`\`\n\nI found one bug.\n\n- **Checked:** \`/addresses\` and \`{{ID}}\` samples.`,
    `\`\`\`json\n${json}\n\`\`\`\nThen run:\n\`\`\`bash\nnpm test\n\`\`\``,
    `The output:\n\`\`\`\nexit 0\n\`\`\`\n\`\`\`json\n${json}\n\`\`\``,
    `${json}\n\nI found one bug.\n\n- **Checked:** \`/addresses\` and \`{{ID}}\` samples.`,
    `I found one bug.\n\n${JSON.stringify(JSON.parse(json), null, 2)}\n\nDone. {"findings":[]}`,
    `${json}\n\nThen run:\n\`\`\`bash\nnpm test\n\`\`\``,
    // Some models close the block on the last line of the JSON.
    `\`\`\`json\n${json}\`\`\``,
    `\`\`\`json\n${json} \`\`\`\n\nDone.`,
    `I found one bug.\n\n\`\`\`json\n${JSON.stringify(JSON.parse(json), null, 2)}\`\`\``,
    `The output:\n\`\`\`json5\n{"exit":0}\`\`\`\n\`\`\`json\n${json}\`\`\``,
  ])
    assert.deepEqual(parseAutonomousReport(answer), expected);
  for (const answer of [
    `Done. ${json}`,
    `${json} Done.`,
    `${json}\n\nCorrected report:\n${json}`,
    `Report:\n${json.slice(0, -1)}\n\nDone.`,
    `Report: \`\`\`json\n${json}\n\`\`\``,
    `\`\`\`json\n${json}\n\`\`\`\n\`\`\`json\n${json}\n\`\`\``,
    `\`\`\`\nexit 0\n\`\`\`\n\`\`\`\n${json}\n\`\`\``,
    `\`\`\`json\n${json}`,
    `\`\`\`json\n${json}\`\`\`\n\`\`\`json\n${json}\`\`\``,
    `\`\`\`json\n${json.slice(0, -1)}\`\`\``,
    `\`\`\`javascript\n${json}\n\`\`\``,
    `\`\`\`json\n{"findings":[],"blockers":[],"extra":true}\n\`\`\``,
    `\`\`\`json\n{broken}\n\`\`\``,
  ])
    assert.throws(() => parseAutonomousReport(answer));
});

// A hunt that proved a bug must not lose it to a long label. Failures: one long
// area, title or list rejects the report; shortening drops findings or accepts
// missing facts; the saved error does not name the wrong field.
test("text over its length limit is shortened instead of losing the report", () => {
  const id = "f1270135-ab59-4230-8d8f-5538aa211aca";
  const finding = {
    ...bug,
    surface: null,
    primaryEvidenceId: id,
    evidenceIds: [id],
    duplicateOf: null,
  };
  const report = (changes: object, coverage: object = {}) =>
    JSON.stringify({
      findings: [{ ...finding, ...changes }],
      blockers: [],
      coverage: { tested: ["Search"], notTested: [], ...coverage },
    });
  const kept = parseAutonomousReport(
    report(
      { title: "Long title ".repeat(30), steps: "Open the page. ".repeat(400) },
      {
        tested: [`List filters (${"provider, ".repeat(20)})`, "Search"],
        notTested: Array.from({ length: 30 }, (_, index) => `Area ${index}`),
      },
    ),
    2,
  );
  assert("coverage" in kept);
  assert.equal(kept.findings.length, 1);
  assert.match(kept.findings[0]!.title, /^Long title .*…$/);
  assert(kept.findings[0]!.title.length <= 200);
  assert(kept.findings[0]!.steps.length <= 4000);
  assert.equal(kept.findings[0]!.actual, bug.actual);
  assert.match(kept.coverage.tested[0]!, /^List filters \(provider, .*…$/);
  assert(kept.coverage.tested[0]!.length <= 120);
  assert.equal(kept.coverage.tested[1], "Search");
  assert.equal(kept.coverage.notTested.length, 20);

  const tooMany = JSON.stringify({
    findings: Array.from({ length: 51 }, () => finding),
    blockers: [],
    coverage: { tested: [], notTested: [] },
  });
  assert.throws(() => parseAutonomousReport(tooMany, 2), /findings/);
  for (const [field, value] of [
    ["steps", ""],
    ["severity", "minor"],
    ["primaryEvidenceId", "not-an-id"],
  ] as const)
    assert.throws(
      () => parseAutonomousReport(report({ [field]: value }), 2),
      (error: { issues?: { path: unknown[] }[] }) =>
        error.issues?.[0]?.path.join(".") === `findings.0.${field}`,
    );
});

// Agents leave out duplicateOf when a bug is new. Failures: the missing answer
// rejects the report and loses every bug in it; a wrong ID is accepted; a
// missing fact is accepted too; the agent is no longer asked for the answer.
test("a hunt that leaves out duplicateOf keeps its bugs", () => {
  const { surface: _, ...facts } = bug;
  const reports = {
    app: { ...facts, surface: null, primaryEvidenceId: randomUUID() },
    repository: {
      ...facts,
      rootCause: "The save request leaves the apartment out.",
      code: [{ path: "src/address.ts", line: 4, text: "save(street)" }],
    },
  };
  for (const source of ["app", "repository"] as const) {
    const parse = (changes: object) =>
      parseAutonomousReport(
        JSON.stringify({
          findings: [{ ...reports[source], ...changes }],
          blockers: [],
          coverage: { tested: ["Addresses"], notTested: [] },
          blockersStoppedTesting: false,
        }),
        2,
        source,
      );
    const [kept] = parse({}).findings;
    assert.equal(kept!.title, bug.title);
    assert(!("duplicateOf" in kept!) || !kept.duplicateOf);
    const id = randomUUID();
    const [repeat] = parse({ duplicateOf: id }).findings;
    assert.equal("duplicateOf" in repeat! && repeat.duplicateOf, id);
    assert.throws(() => parse({ duplicateOf: "PER-1" }), /duplicateOf/);
    assert.throws(() => parse({ impact: undefined }), /impact/);
  }
  for (const schema of [huntReportSchema, investigationReportSchema])
    assert(
      schema.shape.findings.element
        .safeParse({})
        .error!.issues.some((issue) => issue.path[0] === "duplicateOf"),
    );
});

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
    "severity",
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
    assert.equal(first[0]!.severity, "high");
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

// One wrong evidence ID must not cost the other bugs, or the bug it supports.
// Failures: a mistyped, foreign or out-of-scope supporting ID loses the report;
// that evidence is attached anyway; a bug without usable primary evidence is
// saved, or left out without a word; a report with no usable bug looks clean.
test("a wrong evidence ID loses only what it was meant to prove", async () => {
  const directory = await mkdtemp(join(tmpdir(), "lux-evidence-ids-"));
  const store = new Store(directory);
  try {
    const project = store.insert(
      "project",
      projectSchema.parse({ origin: "https://example.com" }),
    );
    const agent = store.insert(
      "agent",
      agentSchema.parse({ projectId: project.id }),
    );
    const run = await new Runner(store).startRun(agent.id);
    const observe = (runId: string, url: string) =>
      store.insert("evidence", {
        runId,
        phase: "explore",
        kind: "browser",
        contextId: "browser",
        action: { action: "observe" },
        observation: { url },
      }).id;
    const shown = observe(run.id, "https://example.com/addresses");
    const other = observe(run.id, "https://example.com/account");
    const outside = observe(run.id, "https://elsewhere.example/");
    const foreign = observe(randomUUID(), "https://example.com/addresses");
    const finding = (
      title: string,
      primaryEvidenceId: string,
      evidenceIds: string[] = [],
    ) => ({ ...bug, title, surface: null, primaryEvidenceId, evidenceIds });
    const save = (...findings: object[]) =>
      saveAutonomousFindings(
        store,
        { ...run, agentReportVersion: 2 },
        JSON.stringify({ findings, blockers: [] }),
        [],
      );

    const saved = await save(
      finding("Address loses the apartment", shown, [
        other,
        randomUUID(),
        foreign,
        outside,
      ]),
      finding("Account page is blank", randomUUID(), [other]),
      finding("Account name is wrong", other),
    );
    assert.deepEqual(
      saved.map((item) => item.title),
      ["Address loses the apartment", "Account name is wrong"],
    );
    const attached = store.forRun("finding", run.id)[0]!.evidenceIds;
    assert(attached.includes(shown) && attached.includes(other));
    assert(!attached.includes(foreign) && !attached.includes(outside));
    const notes = store
      .forRun("event", run.id)
      .filter((event) => /Finding 2 was not saved/.test(event.message));
    assert.equal(notes.length, 1);
    assert.match(notes[0]!.message, /missing or unavailable/);

    for (const id of [randomUUID(), foreign, outside])
      await assert.rejects(save(finding("Nothing usable", id)), /Finding 1: /);
    assert.equal(store.forRun("finding", run.id).length, 2);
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
    const catalogRun = store.insert("run", {
      ...run,
      snapshot: {
        ...run.snapshot,
        agent: {
          ...run.snapshot.agent,
          software: {
            clis: ["gh@2.106.0"],
            packages: [],
            commands: [],
            setup: [],
            credentials: [],
          },
        },
      },
    });
    assert.equal(
      (
        await saveAutonomousFindings(
          store,
          catalogRun,
          JSON.stringify({
            findings: [{ ...bug, surface: "command://gh/" }],
            blockers: [],
          }),
          [],
        )
      ).length,
      1,
    );
    for (const surface of ["command://jq/", "command://gh/api/user"])
      await assert.rejects(
        saveAutonomousFindings(
          store,
          catalogRun,
          JSON.stringify({ findings: [{ ...bug, surface }], blockers: [] }),
          [],
        ),
      );
  } finally {
    store.close();
    await rm(directory, { recursive: true, force: true });
  }
});

// Failure cases: cross-run repeats create roots; retries duplicate occurrences;
// distinct defects merge; verified fixes hide fresh recurrences; evidence is lost.
test("repeated hosted reports preserve one root and reopen verified fixes", async () => {
  const directory = await mkdtemp(join(tmpdir(), "lux-hosted-repeat-"));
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
    const firstRun = await new Runner(store).startRun(agent.id);
    const report = JSON.stringify({ findings: [bug], blockers: [] });
    const [root] = await saveAutonomousFindings(store, firstRun, report, []);
    const secondRun = store.insert("run", { ...firstRun, state: "completed" });
    await Promise.all([
      saveAutonomousFindings(store, secondRun, report, []),
      saveAutonomousFindings(store, secondRun, report, []),
    ]);
    const repeated = store.forRun("finding", secondRun.id);
    assert.equal(repeated.length, 1);
    assert.equal(repeated[0]!.status, "duplicate");
    assert.equal(repeated[0]!.duplicateOf, root!.id);
    assert.notEqual(repeated[0]!.evidenceIds[0], root!.evidenceIds[0]);
    for (const finding of [root!, repeated[0]!])
      store.update("finding", finding.id, {
        observedAt: new Date(Date.now() - 5000).toISOString(),
      });
    const fixedAt = new Date(Date.now() - 1000).toISOString();
    const fix = store.insert("run", {
      ...firstRun,
      state: "completed",
      nativeCheck: {
        findingId: root!.id,
        sourceRunId: firstRun.id,
        expected: bug.expected,
        actual: bug.actual,
        steps: bug.steps,
        surface: bug.surface,
      },
      fixResult: {
        status: "fixed",
        evidenceId: root!.evidenceIds[0]!,
        observedAt: fixedAt,
      },
    });
    store.update("finding", root!.id, {
      resolution: "fixed",
      fixedAt,
      fixRunId: fix.id,
    });
    const thirdRun = store.insert("run", { ...firstRun, state: "completed" });
    const [recurrence] = await saveAutonomousFindings(
      store,
      thirdRun,
      report,
      [],
    );
    assert.equal(recurrence!.duplicateOf, root!.id);
    assert.equal(recurrence!.regressionOf, root!.id);
    assert.equal(store.get("finding", root!.id).resolution, "still_failing");
    const resolved = findingResolutions(
      store.list("finding"),
      store.list("run"),
    );
    assert.equal(
      resolved.find((f) => f.id === root!.id)!.resolution,
      "still_failing",
    );
    const distinctRun = store.insert("run", {
      ...firstRun,
      state: "completed",
    });
    const [distinct] = await saveAutonomousFindings(
      store,
      distinctRun,
      JSON.stringify({
        findings: [
          {
            ...bug,
            actual: "Saving the address deletes the entire customer profile.",
          },
        ],
        blockers: [],
      }),
      [],
    );
    assert.equal(distinct!.duplicateOf, undefined);
    assert.equal(store.list("finding").filter((f) => !f.duplicateOf).length, 2);
    await mkdir("test-results/readiness-f02", { recursive: true });
    await writeFile(
      "test-results/readiness-f02/receipt.json",
      JSON.stringify(
        {
          passed: true,
          oneRootAcrossRepeatedRuns: true,
          retryIdempotent: true,
          freshEvidence: true,
          verifiedFixReopened: true,
          distinctDefectPreserved: true,
        },
        null,
        2,
      ),
    );
  } finally {
    store.close();
    await rm(directory, { recursive: true, force: true });
  }
});

// OpenAI strict output requires every declared field. Hosted shell findings may
// have textual evidence without a Lux browser observation ID; old reports omit it.
test("hosted report schema requires evidenceIds but permits textual command evidence", () => {
  const schema = z.toJSONSchema(autonomousReportSchema) as any;
  const finding = schema.properties.findings.items;
  assert(finding.required.includes("evidenceIds"));
  assert.deepEqual(
    autonomousReportSchema.parse({
      findings: [{ ...bug, evidenceIds: [] }],
      blockers: [],
    }).findings[0]!.evidenceIds,
    [],
  );
  assert.deepEqual(
    autonomousReportSchema.parse({ findings: [bug], blockers: [] }).findings[0]!
      .evidenceIds,
    [],
  );
});

// Failure cases: a harmless defect consumes the finding limit, reaches the feed
// or notifications, missing severity becomes medium, or a later recurrence keeps
// an obsolete severity instead of the current consequence assessment.
test("harmless content is omitted before the finding limit and severity is assessed each time", async () => {
  const directory = await mkdtemp(join(tmpdir(), "lux-standard-"));
  const store = new Store(directory);
  try {
    const project = store.insert(
      "project",
      projectSchema.parse({ origin: "https://docs.stripe.com" }),
    );
    const agent = store.insert(
      "agent",
      agentSchema.parse({
        projectId: project.id,
        mode: "vanilla",
        maxFindings: 1,
      }),
    );
    const run = await new Runner(store).startRun(agent.id);
    const typo = {
      ...bug,
      title:
        'Stray closing parenthesis after "List invoices" link on API Search objects page',
      surface: "https://docs.stripe.com/search",
      severity: "none",
      impact:
        "The sentence reads as a mistake, though the guidance is still understandable. This is a low-severity content defect.",
      actual: "such as List invoices).",
      expected: "such as List invoices.",
      steps: "Open /search and read Data freshness.",
      suggestedFix: "Remove the stray closing parenthesis.",
      evidence: "The rendered paragraph contains the unmatched parenthesis.",
    };
    const useful = {
      ...bug,
      surface: "https://docs.stripe.com/addresses",
      severity: "low",
    };
    const saved = await saveAutonomousFindings(
      store,
      run,
      JSON.stringify({ findings: [typo, useful], blockers: [] }),
      [],
    );
    assert.equal(saved.length, 1);
    assert.equal(saved[0]!.title, bug.title);
    assert.equal(saved[0]!.severity, "low");
    assert.equal(store.forRun("finding", run.id).length, 1);
    assert.throws(() =>
      parseAutonomousReport(
        JSON.stringify({
          findings: [{ ...useful, severity: undefined }],
          blockers: [],
        }),
      ),
    );
    assert.throws(() =>
      parseAutonomousReport(
        JSON.stringify({
          findings: [{ ...useful, severity: "minor" }],
          blockers: [],
        }),
      ),
    );
    assert.equal(
      (
        await saveAutonomousFindings(
          store,
          run,
          JSON.stringify({ findings: [typo], blockers: [] }),
          [],
        )
      ).length,
      0,
    );
  } finally {
    store.close();
    await rm(directory, { recursive: true, force: true });
  }
});

// A rejected report must say what is wrong. It can fail by naming no field,
// by naming fields of a report shape the agent did not write, by calling a
// report without a JSON block "invalid JSON", or by repeating report text,
// which reaches the platform logs.
test("a rejected report names the field or the place that is wrong", () => {
  const problem = (answer: string, version?: 2) => {
    try {
      parseAutonomousReport(answer, version);
    } catch (error) {
      assert(error instanceof Error);
      return agentReportProblem(error);
    }
    assert.fail("The report was accepted.");
  };
  const found = {
    ...bug,
    evidenceIds: [randomUUID()],
  };
  // Version 2 reports name saved evidence instead of a page address.
  const evidence = { surface: null, primaryEvidenceId: found.evidenceIds[0] };
  for (const version of [undefined, 2] as const) {
    const report = (change: Record<string, unknown>) =>
      JSON.stringify({
        findings: [{ ...found, ...(version ? evidence : {}), ...change }],
        blockers: [],
      });
    assert.equal(
      problem(report({ severity: "minor-private" }), version),
      'findings.0.severity: Invalid option: expected one of "none"|"low"|"medium"|"high"|"critical"',
    );
    assert.match(
      problem(report({ steps: undefined }), version),
      /^findings\.0\.steps: Invalid input: expected string/,
    );
  }
  assert.equal(
    problem("I found no bugs.\n```json\n{}\n```\n```json\n{}\n```"),
    "The report must contain one JSON block.",
  );
  assert.equal(
    problem('```json\n{"findings": [],\n "blockers": private-text}\n```'),
    "The JSON has an error.",
  );
  assert.match(
    problem('{"findings": [],\n "blockers": ["private-text" "x"]}'),
    /^The JSON has an error at line 2, column \d+\.$/,
  );
  assert.equal(problem('{"findings": ['), "The JSON ends too early.");
  assert.equal(
    problem("I could not finish the test of private-text."),
    "The answer has no JSON report.",
  );
});
