import { DEFAULT_TEST } from "../src/test-defaults.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import { agentSchema, inScope, projectSchema } from "../src/domain.ts";
import type { Agent, Snapshot } from "../src/domain.ts";
import {
  agentForm,
  agentFormCommand,
  formSections,
  formVersion,
  selectedSettingsSection,
} from "../src/discord-forms.ts";
import {
  createInput,
  executeDiscordCommand,
  parseDiscordCommand,
} from "../src/discord-commands.ts";
import { componentCommand, renderDiscord } from "../src/discord-components.ts";
import { importWorkflow } from "../src/product-contracts.ts";
const agentId = "11111111-1111-4111-8111-111111111111",
  projectId = "22222222-2222-4222-8222-222222222222";
function setup() {
  let agent: Agent = {
    ...createInput("https://target.test/login | Check | Test the page").agent,
    id: agentId,
    projectId,
    createdAt: "2026-09-15",
  };
  const project = {
    ...projectSchema.parse({
      origin: "https://target.test",
      mcps: [
        {
          name: "service",
          url: "https://tools.test",
          tools: ["read", "write"],
        },
      ],
    }),
    id: projectId,
    createdAt: "2026-09-15",
  };
  const writes: { path: string; method: string }[] = [];
  const api = {
    origin: "https://lux.test",
    async request<T>(path: string, method = "GET", body?: unknown): Promise<T> {
      if (method !== "GET") writes.push({ path, method });
      if (path === "/projects") return [project] as T;
      if (path.startsWith("/projects/")) return project as T;
      if (method === "PUT" || method === "POST") {
        const input = agentSchema.parse(body);
        agent = {
          ...agent,
          ...input,
          software: input.software,
          cronExpression: input.cronExpression,
          scheduleStartAt: input.scheduleStartAt,
          scheduleEndAt: input.scheduleEndAt,
          maxScheduledRuns: input.maxScheduledRuns,
          maxScheduledMinutes: input.maxScheduledMinutes,
          maxScheduledCostCents: input.maxScheduledCostCents,
        };
      }
      return agent as T;
    },
  };
  const execute = (command: string) =>
    executeDiscordCommand(
      api,
      parseDiscordCommand(command),
      "test-command-123456789",
    );
  const save = async (
    section: (typeof formSections)[number],
    fields: Record<string, string>,
    selected: Record<string, string[]> = {},
    index = 0,
  ) => {
    const modal = agentForm(section, agent, index).toJSON();
    const command = agentFormCommand(
      modal.custom_id,
      (id) => fields[id] ?? "",
      (id) => selected[id] ?? [],
    );
    const result = await execute(command);
    if (result.card?.kind !== "schedule-review") return result;
    // This comprehensive editor journey explicitly confirms each schedule review.
    const payload = JSON.stringify(
      renderDiscord(result, api.origin, "test-command-123456789"),
    );
    const match = /"custom_id":"(lux:confirm-schedule:[^"]+)"/.exec(payload);
    assert(match);
    return execute(componentCommand(match[1]!, [], () => command));
  };
  return {
    get agent() {
      return agent;
    },
    project,
    writes,
    execute,
    save,
  };
}
// Failure cases: optional instructions accidentally become required; creation starts a
// run; old open forms lose scope; invalid URLs write; a section routes to the wrong
// editor; editing one section resets saved values or enables a schedule.
test("Simple creation saves manual agents and advanced settings reuse every detailed editor", async () => {
  const receipts: unknown[] = [];
  for (const instructions of [
    "",
    "  ",
    "Check expired sign-in links | and logout.",
  ]) {
    const s = setup();
    // A form opened before the create-and-run form still saves without starting.
    const modal = { custom_id: "lux:form-create-v3" };
    const command = agentFormCommand(
      modal.custom_id,
      (id) => {
        if (id === "url") return "https://target.test/login";
        assert.equal(id, "instructions");
        return instructions;
      },
      () => {
        throw new Error("Simple creation must not read a select field");
      },
    );
    const created = await s.execute(command);
    assert.equal(s.agent.name, "target.test");
    assert.equal(s.agent.task, instructions.trim() || "Find any bug.");
    assert.equal(s.agent.intervalMinutes, 0);
    assert.equal(s.agent.cronExpression, undefined);
    assert.equal(s.agent.maxCostCents, DEFAULT_TEST.maxCostCents);
    assert.deepEqual(s.writes, [{ path: "/agents", method: "POST" }]);
    const card = renderDiscord(created, "https://lux.test", "test");
    assert.match(JSON.stringify(card), /Advanced settings/);
    assert.equal(
      componentCommand(`lux:settings:${agentId}`),
      `settings ${agentId}`,
    );
    const settings = await s.execute(`settings ${agentId}`);
    const menuCard = renderDiscord(settings, "https://lux.test", "test");
    const all = (value: unknown): Record<string, unknown>[] => {
      if (!value || typeof value !== "object") return [];
      return [
        value as Record<string, unknown>,
        ...Object.values(value).flatMap(all),
      ];
    };
    const menu = all(menuCard).find(
      (c) => c.custom_id === `lux:select-settings:${agentId}`,
    );
    assert(menu);
    const options = menu.options as { value: string }[];
    assert.deepEqual(
      options.map((o) => o.value).sort(),
      [
        "basics",
        "instructions",
        "rules",
        "budget",
        "model",
        "schedule",
        "timing",
        "schedule_limits",
        "notifications",
        "tool-list",
        "files",
        "clis",
        "guardrails",
      ].sort(),
    );
    for (const option of options) {
      const section = selectedSettingsSection([option.value]);
      if (section === "rules" || section === "tool-list") {
        const destination = componentCommand(`lux:select-settings:${agentId}`, [
          section,
        ]);
        const result = await s.execute(destination);
        assert.equal(result.card?.kind, "settings");
      } else {
        assert(agentForm(section, s.agent).toJSON().components.length <= 5);
      }
    }
    await s.save("basics", {
      name: "Sign-in",
      role: s.agent.role,
      task0: s.agent.task,
    });
    await s.save(
      "rule",
      { path: "/login" },
      {
        methods: ["GET", "HEAD"],
        purpose: ["test"],
        effect: ["resource"],
        operation: ["save"],
      },
    );
    assert.equal(s.agent.name, "Sign-in");
    assert.equal(s.agent.task, instructions.trim() || "Find any bug.");
    assert.equal(s.agent.rules[0]!.path, "/login");
    assert.deepEqual(s.agent.rules[0]!.methods, ["GET", "HEAD"]);
    assert.equal(s.agent.maxCostCents, DEFAULT_TEST.maxCostCents);
    assert.equal(s.agent.intervalMinutes, 0);
    assert(
      s.writes.every(
        (w) => w.path === "/agents" || w.path === `/agents/${agentId}`,
      ),
    );
    receipts.push({
      input: { url: "https://target.test/login", instructions },
      create: card,
      settings: menuCard,
      saved: s.agent,
      writes: s.writes,
    });
  }
  if (process.env.LUX_DISCORD_FORM_EVIDENCE) {
    const { writeFileSync } = await import("node:fs");
    writeFileSync(
      process.env.LUX_DISCORD_FORM_EVIDENCE,
      JSON.stringify(receipts, null, 2),
    );
  }
  for (const values of [[], ["unknown"], ["basics", "budget"]])
    assert.throws(() => selectedSettingsSection(values));
  assert.throws(() =>
    componentCommand(`lux:select-settings:${agentId}:extra`, ["rules"]),
  );
  assert.throws(() => componentCommand("lux:select-settings:bad", ["rules"]));
  const s = setup();
  for (const url of [
    "https://a:b@target.test",
    "file:///tmp/test",
    "https://target.test?secret=x",
  ]) {
    await assert.rejects(
      s.execute(`create-form ${JSON.stringify({ url, instructions: "" })}`),
    );
  }
  assert.equal(s.writes.length, 0);
});

test("Create chooses exact, prefix, or all paths and explicit methods without starting a run", async () => {
  for (const [path, allowed, denied] of [
    ["", "/payments", "https://other.test/"],
    ["/login", "/login", "/payments"],
    ["/*", "/payments", "https://other.test/"],
    ["/payments/*", "/payments/card", "/payments"],
  ]) {
    const s = setup();
    const fields: Record<string, string> = {
      url: "https://target.test/login",
      name: "Check | page",
      task: "Check | the page",
      path: path!,
    };
    const modal = { custom_id: "lux:form-create-v2" };
    await s.execute(
      agentFormCommand(
        modal.custom_id,
        (id) => fields[id]!,
        () => ["GET", "HEAD"],
      ),
    );
    const snapshot = { project: s.project, agent: s.agent } as Snapshot;
    assert(inScope(new URL(allowed!, s.project.origin).href, "GET", snapshot));
    assert(!inScope(new URL(denied!, s.project.origin).href, "GET", snapshot));
    assert(!inScope(s.project.origin + "/login", "POST", snapshot));
    assert.equal(s.agent.intervalMinutes, 0);
    assert.equal(s.agent.name, "Check | page");
    assert.deepEqual(s.writes, [{ path: "/agents", method: "POST" }]);
  }
  const s = setup();
  await s.execute(
    agentFormCommand(
      "lux:form-create-v2",
      (id) =>
        ({
          url: "https://target.test",
          name: "Writes",
          task: "Check writes",
          path: "/*",
        })[id]!,
      () => ["GET", "POST", "DELETE"],
    ),
  );
  assert.deepEqual(s.agent.rules[0]!.methods, ["GET", "POST", "DELETE"]);
  assert.equal(s.agent.rules[0]!.effect, "resource");
});
test("Every editable agent field has a native form and preserves other fields", async () => {
  const s = setup();
  const imported = importWorkflow(
    "Scope: GET /login\nGoal: Open sign-in\nExpected: The sign-in form appears",
    "Sign-in guide",
  ).expectations;
  await s.execute(
    `configure ${agentId} ${JSON.stringify({ expectations: imported })}`,
  );
  await s.save("model", { billing_key: "acme" }, { model: ["gpt-6.1-terra"] });
  assert.equal(s.agent.providerKeyId, "acme");
  assert.equal(s.agent.model, "gpt-6.1-terra");
  await assert.rejects(s.save("model", {}, { model: ["unknown-model"] }));
  await s.save("basics", {
    name: "New",
    role: "Administrator",
    task0: "a".repeat(4000),
    task1: '"'.repeat(4000),
    task2: "c".repeat(3998),
  });
  assert.equal(s.agent.task.length, 12000);
  assert.equal(s.agent.role, "Administrator");
  await s.save("instructions", {
    systemPrompt0: "Focus on checkout.",
    systemPrompt1: "",
    systemPrompt2: "",
  });
  assert.equal(s.agent.systemPrompt, "Focus on checkout.");
  await s.save(
    "budget",
    {
      minutes: "7",
      actions: "90",
      findings: "8",
      costDollars: "1.00",
      verificationMinutes: "4",
    },
    { mode: ["coverage"] },
  );
  assert.equal(s.agent.mode, "coverage");
  assert.equal(s.agent.maxMinutes, 7);
  assert.equal(s.agent.maxActions, 90);
  assert.equal(s.agent.maxFindings, 8);
  assert.equal(s.agent.maxCostCents, 100);
  assert.equal(s.agent.verificationMaxMinutes, 4);
  await s.save(
    "guardrails",
    { origins: "https://api.target.test\nhttps://login.target.test" },
    { strictBrowserScope: ["true"], requireCleanup: ["true"] },
  );
  assert.equal(s.agent.strictBrowserScope, true);
  assert.equal(s.agent.requireCleanup, true);
  assert.deepEqual(s.agent.additionalOrigins, [
    "https://api.target.test",
    "https://login.target.test",
  ]);
  await s.save(
    "rule",
    { path: "/*" },
    {
      methods: ["GET", "HEAD"],
      purpose: ["test"],
      effect: ["resource"],
      operation: ["save"],
    },
  );
  assert.equal(s.agent.rules[0]!.path, "/*");
  await s.save(
    "rule",
    { path: "/session" },
    {
      methods: ["POST"],
      purpose: ["support"],
      effect: ["session"],
      operation: ["save"],
    },
    1,
  );
  assert.equal(s.agent.rules[1]!.purpose, "support");
  assert.equal(s.agent.rules[1]!.effect, "session");
  await s.save("tools", { tools0: "service/read\nservice/write" });
  assert.deepEqual(s.agent.mcpTools, ["service/read", "service/write"]);
  await s.save(
    "files",
    {},
    { inputFiles: ["33333333-3333-4333-8333-333333333333"] },
  );
  assert.deepEqual(s.agent.inputFiles, [
    "33333333-3333-4333-8333-333333333333",
  ]);
  await s.save(
    "schedule",
    { interval: "60", start: "22:00", end: "06:00", monthly: "2" },
    { days: ["1", "3"] },
  );
  assert.deepEqual(s.agent.scheduleWindow, {
    days: [1, 3],
    start: "22:00",
    end: "06:00",
    maxRunsPerMonth: 2,
  });
  assert.equal(s.agent.intervalMinutes, 60);
  await s.save(
    "budget",
    { minutes: "8", actions: "90", findings: "8", costDollars: "1.00" },
    { mode: ["coverage"] },
  );
  assert.equal(
    s.agent.intervalMinutes,
    60,
    "editing a scheduled agent must preserve its schedule",
  );
  await s.save(
    "schedule",
    { interval: "0", start: "22:00", end: "06:00", monthly: "2" },
    { days: ["1", "3"] },
  );
  assert.equal(s.agent.intervalMinutes, 0);
  await s.save("timing", {
    cron: "0 9 * * 1-5 x4",
    zone: "America/New_York",
    total: "4",
  });
  assert.equal(s.agent.cronExpression, "0 9 * * 1-5 x4");
  assert.equal(s.agent.maxScheduledRuns, 4);
  await s.save(
    "budget",
    { minutes: "8", actions: "90", findings: "8", costDollars: "1.00" },
    { mode: ["coverage"] },
  );
  await s.save(
    "schedule_limits",
    { totalMinutes: "36", totalCost: "200" },
    { stopOnFinding: ["true"] },
  );
  assert.equal(s.agent.maxScheduledMinutes, 36);
  assert.equal(s.agent.maxScheduledCostCents, 200);
  assert.equal(s.agent.stopOnFinding, true);
  await s.save(
    "notifications",
    {},
    {
      "finding.confirmed": ["true"],
      "finding.suspected": ["true"],
      "run.failed": ["true"],
      "schedule.completed": ["true"],
      "run.thread": ["true"],
    },
  );
  assert.deepEqual(s.agent.notificationEvents, [
    "finding.confirmed",
    "finding.suspected",
    "run.failed",
    "schedule.completed",
    "run.thread",
  ]);
  await s.save("timing", { zone: "UTC" });
  assert.equal(s.agent.cronExpression, undefined);
  assert.equal(s.agent.task.length, 12000);
  assert.equal(s.agent.rules.length, 2);
  assert.deepEqual(s.agent.expectations, imported);
  assert(
    s.writes.every(
      (w) => w.method === "PUT" && w.path === `/agents/${agentId}`,
    ),
  );
  const settings = await s.execute(`settings ${agentId}`);
  const rendered = JSON.stringify(
    renderDiscord(settings, "https://lux.test", "test"),
  );
  for (const label of [
    "Name, role, task",
    "Scope",
    "Run limits",
    "Schedule",
    "Interval and windows",
    "Schedule limits",
    "Notifications",
    "MCP tools",
    "Files",
  ])
    assert(rendered.includes(label));
  const editable = Object.keys(agentSchema.shape).filter(
    // Contract files use the dashboard import preview; Discord forms retain them.
    // Workspace automation identity and private connectors are company
    // settings managed in the dashboard and API; Discord forms retain them.
    (k) =>
      ![
        "projectId",
        "software",
        "expectations",
        "automationId",
        "connectorId",
      ].includes(k),
  );
  assert.deepEqual(
    editable.sort(),
    [
      "name",
      "task",
      "systemPrompt",
      "role",
      "rules",
      "additionalOrigins",
      "mcpTools",
      "apiCredentials",
      "inputFiles",
      "model",
      "providerKeyId",
      "execution",
      "mode",
      "maxFindings",
      "maxActions",
      "maxCostCents",
      "maxMinutes",
      "verificationMaxMinutes",
      "scheduleWindow",
      "intervalMinutes",
      "cronExpression",
      "scheduleTimeZone",
      "scheduleStartAt",
      "scheduleEndAt",
      "maxScheduledRuns",
      "maxScheduledMinutes",
      "maxScheduledCostCents",
      "stopOnFinding",
      "notificationEvents",
      "strictBrowserScope",
      "requireCleanup",
    ].sort(),
  );
});
test("Rule removal never grants broad access; stale and invalid forms do not write", async () => {
  const s = setup();
  const fields = { path: "/login" };
  const selections = {
    methods: ["GET"],
    purpose: ["test"],
    effect: ["resource"],
    operation: ["remove"],
  };
  await assert.rejects(s.save("rule", fields, selections), /Keep at least one/);
  assert.equal(s.writes.length, 0);
  const old = agentForm("rule", s.agent).toJSON();
  await s.save(
    "rule",
    { path: "/health" },
    { ...selections, operation: ["save"] },
  );
  const count = s.writes.length;
  await assert.rejects(
    s.execute(
      agentFormCommand(
        old.custom_id,
        (id) => fields[id as keyof typeof fields],
        (id) => selections[id as keyof typeof selections],
      ),
    ),
    /settings changed/,
  );
  assert.equal(s.writes.length, count);
  for (const path of ["https://other.test/", "/../x", "/a?b=c", "/a*b"])
    await assert.rejects(async () =>
      s.save("rule", { path }, { ...selections, operation: ["save"] }),
    );
  await assert.rejects(async () =>
    s.save(
      "schedule",
      { interval: "1", start: "09:00", end: "09:00", monthly: "1" },
      { days: ["1"] },
    ),
  );
  await s.save(
    "rule",
    { path: "/other" },
    { ...selections, operation: ["save"] },
    1,
  );
  await s.save("rule", { path: "/other" }, selections, 1);
  assert.equal(s.agent.rules.length, 1);
  assert.equal(s.agent.rules[0]!.path, "/health");
});
test("Maximum tasks, scope lists, and MCP permissions fit native component limits", async () => {
  const s = setup();
  const agent = {
    ...s.agent,
    task: "x".repeat(12000),
    rules: Array.from({ length: 100 }, (_, i) => ({
      ...s.agent.rules[0]!,
      path: `/${i}`,
    })),
    mcpTools: Array.from(
      { length: 50 },
      (_, i) => `${"a".repeat(100)}/${String(i).padEnd(200, "b")}`,
    ),
  };
  for (const section of formSections) {
    const modal = agentForm(section, agent).toJSON();
    assert(modal.components.length <= 5);
    for (const label of modal.components) {
      assert(label.type === 18);
      assert((label.description?.length ?? 0) <= 100);
    }
  }
  const modal = agentForm("tools", agent).toJSON();
  const vals = Object.fromEntries(
    modal.components.map((c) => {
      assert(c.type === 18 && c.component.type === 4);
      return [c.component.custom_id, c.component.value ?? ""];
    }),
  );
  const cmd = agentFormCommand(
    modal.custom_id,
    (id) => vals[id]!,
    () => [],
  );
  const data = JSON.parse(
    parseDiscordCommand(cmd).argument.slice(agentId.length + 1),
  );
  assert.deepEqual(data.values.mcpTools, agent.mcpTools);
  assert.throws(() => agentForm("rule", agent, 100));
  assert.equal(componentCommand(`lux:edit:${agentId}`), `settings ${agentId}`);
  assert.equal(
    componentCommand(`lux:rules:${agentId}:3`),
    `rules ${agentId} 3`,
  );
  assert.throws(() => componentCommand(`lux:rules:${agentId}:-1`));
  assert.equal(
    formVersion(agent, "budget"),
    formVersion({ ...agent, task: "changed" }, "budget"),
  );
});

test("Discord trimming cannot alter an unchanged task when saving the name or role", async () => {
  const s = setup();
  const task = "a".repeat(3999) + " " + " b".repeat(2000) + "c".repeat(4000);
  s.agent.task = task;
  await s.save("basics", {
    name: "Renamed",
    role: "Reader",
    ...Object.fromEntries(
      [0, 1, 2].map((i) => [
        `task${i}`,
        task.slice(i * 4000, (i + 1) * 4000).trim(),
      ]),
    ),
  });
  assert.equal(s.agent.task, task);
  await s.save("basics", {
    name: "Renamed",
    role: "Reader",
    task0: "First paragraph.",
    task1: "Second paragraph.",
  });
  assert.equal(s.agent.task, "First paragraph.\nSecond paragraph.");
});

// Money fields must never silently multiply legacy cents, round a fractional cent,
// reset another limit, or enable recurring runs.
test("Run limits fit five controls and save decimal dollars exactly", async () => {
  const s = setup();
  const modal = agentForm("budget", s.agent).toJSON();
  assert.match(modal.custom_id, /form-budget-dollars:/);
  assert.equal(modal.components.length, 5);
  for (const [input, cents] of [
    ["0.29", 29],
    [".50", 50],
    ["1000.00", 100000],
  ] as const) {
    await s.save(
      "budget",
      { minutes: "20", actions: "100", findings: "3", costDollars: input },
      { mode: ["first"] },
    );
    assert.equal(s.agent.maxCostCents, cents);
    assert.equal(s.agent.maxMinutes, 20);
    assert.equal(s.agent.maxActions, 100);
    assert.equal(s.agent.maxFindings, 3);
    assert.equal(s.agent.intervalMinutes, 0);
  }
  const saved = s.writes.length;
  for (const input of ["0", "-1", "0.001", "1e2", "1,00", "NaN", "1000.01"]) {
    await assert.rejects(async () =>
      s.save(
        "budget",
        { minutes: "20", actions: "100", findings: "3", costDollars: input },
        { mode: ["first"] },
      ),
    );
  }
  assert.equal(s.writes.length, saved);
  const legacy = agentForm("budget", s.agent)
    .toJSON()
    .custom_id.replace("form-budget-dollars:", "form-budget:");
  await s.execute(
    agentFormCommand(
      legacy,
      (id) =>
        ({ minutes: "20", actions: "100", findings: "3", costCents: "29" })[
          id
        ]!,
      () => ["first"],
    ),
  );
  assert.equal(s.agent.maxCostCents, 29);
});

// A visible summary must not hide non-read methods, edit the wrong indexed rule,
// omit guardrails, exceed native limits, or make later rules unreachable.
test("Scope lists show permissions directly and paginate five editable rules", async () => {
  const s = setup();
  const rules = Array.from({ length: 6 }, (_, i) => ({
    ...s.agent.rules[0]!,
    path: `/area${i}/*`,
    methods: i === 0 ? ["GET", "POST"] : ["GET"],
  }));
  await s.execute(
    `configure ${agentId} ${JSON.stringify({ rules, requireCleanup: true })}`,
  );
  const first = await s.execute(`rules ${agentId}`);
  assert(first.card?.kind === "settings");
  const payload = renderDiscord(first, "https://lux.test", "scope-1");
  const json = JSON.stringify(payload);
  assert.match(json, /GET, POST/);
  assert.match(json, /cleanup registration required/);
  assert.match(json, /Guardrails/);
  assert(!json.includes("select-rule"));
  for (let i = 0; i < 5; i++) assert(json.includes(`lux:rule:${agentId}:${i}`));
  assert(!json.includes(`/area5/`));
  const next = renderDiscord(
    await s.execute(`rules ${agentId} 1`),
    "https://lux.test",
    "scope-2",
  );
  assert(JSON.stringify(next).includes(`lux:rule:${agentId}:5`));
  assert(!JSON.stringify(next).includes(`/area0/`));
  assert.equal(
    componentCommand(`lux:rules:${agentId}:1`),
    `rules ${agentId} 1`,
  );
  const modal = agentForm("rule", s.agent, 5).toJSON();
  const vals = { path: "/changed/*" };
  await s.execute(
    agentFormCommand(
      modal.custom_id,
      (id) => vals[id as keyof typeof vals],
      (id) =>
        ({
          methods: ["GET"],
          purpose: ["test"],
          effect: ["resource"],
          operation: ["save"],
        })[id]!,
    ),
  );
  assert.equal(s.agent.rules[5]!.path, "/changed/*");
  assert.equal(s.agent.rules[0]!.path, "/area0/*");
});

test("native CLI selection saves and clears the catalog without changing the task", async () => {
  const s = setup(),
    task = s.agent.task;
  await s.save("clis", {}, { clis: ["gh@2.106.0", "jq@1.8.2"] });
  assert.deepEqual(s.agent.software?.clis, ["gh@2.106.0", "jq@1.8.2"]);
  assert.equal(s.agent.task, task);
  await s.save("clis", {}, { clis: [] });
  assert.equal(s.agent.software, undefined);
  assert.equal(s.agent.task, task);
});
