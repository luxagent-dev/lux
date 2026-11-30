import { discordMessageResponse } from "../src/discord-components.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MessageFlags } from "discord.js";
import { DiscordStore } from "../src/discord-store.ts";
import {
  discordHistory,
  allowedMessage,
  connectedMention,
  finalReport,
  deliverDiscordWatch,
  discordConfigSchema,
  immediateDiscordResponse,
} from "../src/discord-bot.ts";
import {
  createInput,
  mentionCommand,
  parseDiscordCommand,
  executeDiscordCommand,
  reportText,
  LuxDiscordAPI,
  discordHelp,
} from "../src/discord-commands.ts";
import type { RunReport } from "../src/discord-commands.ts";
const agentId = "11111111-1111-4111-8111-111111111111",
  projectId = "22222222-2222-4222-8222-222222222222",
  runId = "33333333-3333-4333-8333-333333333333";

// A newly accepted run has no report yet. It must not claim work has started.
test("queued Discord run cards describe waiting and retain the Stop action", () => {
  const agent = {
    ...createInput("https://target.test | Docs | Check the docs").agent,
    mode: "vanilla" as const,
    id: agentId,
    projectId,
    createdAt: new Date().toISOString(),
  };
  const run = {
    id: runId,
    agentId,
    state: "queued",
    snapshot: { agent, project: { origin: "https://target.test" } },
    createdAt: new Date().toISOString(),
  } as RunReport["run"];
  const output = JSON.stringify(
    discordMessageResponse(
      { text: "", card: { kind: "run", run } },
      "https://lux.test",
      "queued-ack",
    ),
  );
  assert.match(output, /Waiting to start/);
  assert(!output.includes("working on the assignment"));
  assert.match(output, new RegExp(`lux:stop:${runId}`));
});

// Protocol failures: a long result exceeds Discord's plain-message limit,
// components lack their required flag, or replies can ping other users.
test("connected command replies carry long results in native components", () => {
  const long = "x".repeat(2800);
  const response = discordMessageResponse(
    { text: long },
    "https://lux.test",
    "message-1",
  );
  assert(!("content" in response));
  assert.equal(response.flags, MessageFlags.IsComponentsV2);
  assert.deepEqual(response.allowedMentions, { parse: [], repliedUser: false });
  const payload = JSON.parse(JSON.stringify(response));
  const text = payload.components
    .flatMap(
      (item: { components?: { content?: string }[] }) => item.components || [],
    )
    .map((item: { content?: string }) => item.content || "")
    .join("");
  assert(text.includes(long));
});

test("Discord mentions and identity boundaries reject other users, bots, channels, guilds and DMs", () => {
  const config = { guildId: "guild", channelId: "channel", userId: "owner" };
  const message = {
    guildId: "guild",
    channelId: "channel",
    author: { id: "owner", bot: false },
  };
  assert(allowedMessage(config, message));
  for (const change of [
    { guildId: null },
    { guildId: "other" },
    { channelId: "other" },
    { author: { id: "other", bot: false } },
    { author: { id: "owner", bot: true } },
  ])
    assert(!allowedMessage(config, { ...message, ...change }));
  const connected = { ...config, applicationId: "123" };
  const mention = {
    ...message,
    id: "987",
    content: "<@123> find a bug in my app",
    channelId: "another",
    author: { id: "another-user", bot: false },
  };
  assert.deepEqual(connectedMention(connected, mention), {
    text: "find a bug in my app",
    messageId: "987",
    userId: "another-user",
    workspaceId: "guild",
    channelId: "another",
  });
  assert.equal(
    connectedMention(connected, { ...mention, guildId: null }),
    null,
  );
  assert.equal(
    connectedMention(connected, {
      ...mention,
      author: { id: "another-user", bot: true },
    }),
    null,
  );
  assert.equal(mentionCommand("<@123> start abc", "123"), "start abc");
  assert.equal(mentionCommand(" <@!123> help", "123"), "help");
  for (const text of [
    "hello <@123> start abc",
    "<@456> help",
    "@Lux help",
    "<@1234> help",
  ])
    assert.equal(mentionCommand(text, "123"), null);
  assert.deepEqual(parseDiscordCommand(" START abc "), {
    name: "start",
    argument: "abc",
  });
  assert.deepEqual(parseDiscordCommand(""), { name: "help", argument: "" });
  assert.throws(() => parseDiscordCommand("x".repeat(12001)));
  assert(discordHelp.length < 1900);
});

test("Help and Command guide reply through the interaction without an API request", async () => {
  const api = {
    origin: "https://lux.test",
    async request(): Promise<never> {
      throw new Error("Static commands must not call Lux.");
    },
  };
  for (const command of ["help", "commands"]) {
    const response = await immediateDiscordResponse(command, api, "click-1");
    assert(response);
    assert.equal(
      response.flags,
      MessageFlags.Ephemeral | MessageFlags.IsComponentsV2,
    );
    assert.match(
      JSON.stringify(response.components),
      /Lux testing agents|Use \/lux to choose a command/,
    );
  }
  assert.equal(await immediateDiscordResponse("agents", api, "click-2"), null);
  assert.equal(
    await immediateDiscordResponse("help extra", api, "click-3"),
    null,
  );
});

test("create requires an explicit task and defaults to all target paths within a bounded run", () => {
  const input = createInput("https://target.test/login | Login | Check login");
  assert.equal(input.origin, "https://target.test");
  assert.equal(input.agent.rules[0]!.path, "/*");
  assert.deepEqual(input.agent.rules[0]!.methods, [
    "GET",
    "HEAD",
    "POST",
    "PUT",
    "PATCH",
    "DELETE",
    "OPTIONS",
  ]);
  assert.equal(input.agent.maxMinutes, 15);
  assert.equal(input.agent.maxActions, 1000);
  assert.equal(input.agent.maxCostCents, 25);
  assert.equal(input.agent.intervalMinutes, 0);
  for (const value of [
    "https://target.test | No task",
    "https://a:b@target.test | Agent | Task",
    "https://target.test?token=x | Agent | Task",
    "file:///etc/passwd | Agent | Task",
    "https://target.test | | Task",
  ])
    assert.throws(() => createInput(value));
});

test("command retries reuse the existing API idempotency contract and existing project", async () => {
  const calls: { path: string; method: string; body: unknown; key?: string }[] =
    [];
  const receipts = new Map<string, unknown>();
  const api = {
    origin: "https://lux.test",
    async request<T>(
      path: string,
      method = "GET",
      body?: unknown,
      key?: string,
    ): Promise<T> {
      calls.push({ path, method, body, key });
      if (path === "/projects" && method === "GET")
        return [{ id: projectId, origin: "https://target.test" }] as T;
      if (key && receipts.has(key)) return receipts.get(key) as T;
      const result =
        path === "/agents"
          ? { ...(body as object), id: agentId }
          : path.endsWith("/runs")
            ? { id: runId, state: "queued" }
            : {};
      if (key) receipts.set(key, result);
      return result as T;
    },
  };
  const command = parseDiscordCommand(
    "create https://target.test/login | Login | Check login",
  );
  const first = await executeDiscordCommand(
    api,
    command,
    "1549095175475961927",
  );
  assert.deepEqual(
    await executeDiscordCommand(api, command, "1549095175475961927"),
    first,
  );
  assert.equal(
    calls.filter((c) => c.path === "/projects" && c.method === "POST").length,
    0,
  );
  assert.equal(receipts.size, 1);
  const run = await executeDiscordCommand(
    api,
    parseDiscordCommand(`start ${agentId}`),
    "1549095175475961928",
  );
  assert.equal(run.runId, runId);
  assert.equal(receipts.size, 2);
  assert.deepEqual(
    await executeDiscordCommand(
      api,
      parseDiscordCommand(`start ${agentId}`),
      "1549095175475961928",
    ),
    run,
  );
  assert.equal(receipts.size, 2);
  for (const c of calls.filter((c) => c.method === "POST"))
    assert.match(c.key!, /^[A-Za-z0-9_-]{16,100}$/);
});

test("configuration and control cannot bypass existing validation", async () => {
  const requests: { path: string; method: string; body: unknown }[] = [];
  const base = {
    ...createInput("https://target.test/login | Login | Check login").agent,
    projectId,
    id: agentId,
  };
  const api = {
    origin: "https://lux.test",
    async request<T>(path: string, method = "GET", body?: unknown): Promise<T> {
      requests.push({ path, method, body });
      return (
        method === "PUT" ? { ...(body as object), id: agentId } : base
      ) as T;
    },
  };
  await executeDiscordCommand(
    api,
    parseDiscordCommand(`configure ${agentId} {"maxMinutes":2}`),
    "command-id-123456789",
  );
  assert.deepEqual(requests.findLast((r) => r.method === "PUT")!.body, {
    ...createInput("https://target.test/login | Login | Check login").agent,
    projectId,
    maxMinutes: 2,
  });
  for (const cmd of [
    `configure ${agentId} {"projectId":"other"}`,
    `configure ${agentId} {"unexpected":true}`,
    `configure ${agentId} {"maxMinutes":1441}`,
    `start not-a-uuid`,
    `stop ${runId} extra`,
    `message ${runId}`,
    "limits 1 20 extra",
    "delete-project bad-id",
    "other",
  ]) {
    await assert.rejects(
      executeDiscordCommand(
        api,
        parseDiscordCommand(cmd),
        "command-id-123456789",
      ),
    );
  }
});

test("durable inbox and watches survive a restart without repeating completed commands", () => {
  const dir = mkdtempSync(join(tmpdir(), "lux-discord-test-"));
  const path = join(dir, "state.sqlite");
  try {
    let store = new DiscordStore(path, "owner-channel");
    assert(store.add("message1", "start agent"));
    assert(!store.add("message1", "different command"));
    assert.throws(() => new DiscordStore(path, "owner-channel"));
    store.replyAttempt("message1");
    store.reply("message1", "reply1");
    store.finish("message1", "accepted", runId);
    store.close();
    store = new DiscordStore(path, "owner-channel");
    assert.equal(store.next(), undefined);
    assert.equal(store.pendingResponses()[0]!.reply_id, "reply1");
    assert.equal(store.pendingResponses("message1").length, 1);
    assert.equal(store.pendingResponses("other").length, 0);
    assert.equal(store.watches()[0]!.run_id, runId);
    store.delivered("message1");
    store.notified("message1", "final1");
    assert.equal(store.pendingResponses().length, 0);
    assert.equal(store.watches().length, 0);
    store.close();
    assert.throws(() => new DiscordStore(path, "other-owner"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("final reports distinguish bugs, incomplete work and cleanup", () => {
  const report = {
    run: {
      id: runId,
      state: "completed",
      snapshot: { agent: { name: "Example @everyone", maxActions: 40 } },
      actions: 12,
    },
    findings: [],
    coverage: [{ status: "passed" }, { status: "planned" }],
    resources: [],
    worker: { state: "retired" },
  } as unknown as RunReport;
  assert(finalReport(report));
  assert.match(
    reportText(report, "https://lux.test"),
    /No issues found in this run/,
  );
  assert(!reportText(report, "https://lux.test").includes("@everyone"));
  report.run.state = "blocked";
  report.worker = { state: "active" };
  assert(!finalReport(report));
  report.worker = { state: "retired" };
  assert(finalReport(report));
  assert.match(reportText(report, "https://lux.test"), /did not complete/);
  report.findings = [
    { id: "candidate", status: "candidate", title: "Not confirmed" },
    {
      id: "confirmed",
      status: "confirmed",
      title: "Confirmed bug",
      severity: "high",
    },
  ] as RunReport["findings"];
  const text = reportText(report, "https://lux.test");
  assert.match(text, /1 confirmed bug/);
  assert.match(text, /still need verification/);
  assert.match(text, /Confirmed bug/);
  assert(!text.includes("Not confirmed"));
  report.findings = [
    {
      id: "suspected",
      status: "suspected",
      title: "Saved text disappears",
      severity: "medium",
    },
  ] as RunReport["findings"];
  const suspectedText = reportText(report, "https://lux.test");
  assert.match(suspectedText, /1 suspected issue/);
  assert.match(suspectedText, /Saved text disappears/);
  assert(!suspectedText.includes("No confirmed bugs"));
  report.run.fixCheck = { findingId: "finding" } as NonNullable<
    RunReport["run"]["fixCheck"]
  >;
  report.run.fixResult = { status: "still_failing", evidenceId: "evidence" };
  assert.match(reportText(report, "https://lux.test"), /no final verdict yet/);
  report.run.state = "completed";
  assert.match(reportText(report, "https://lux.test"), /bug is still present/);
  assert(!reportText(report, "https://lux.test").includes("No confirmed bugs"));
});

test("service configuration requires a specific account, channel, and secure API origin", () => {
  const good = {
    token: "x".repeat(30),
    applicationId: "1549092389191417868",
    guildId: "624080684541149184",
    channelId: "1549095175475961927",
    userId: "175819255013441536",
    luxToken: "lux_" + "x".repeat(43),
    origin: "https://lux.test",
    statePath: "state.sqlite",
  };
  assert(discordConfigSchema.safeParse(good).success);
  for (const field of [
    "token",
    "applicationId",
    "guildId",
    "channelId",
    "userId",
    "luxToken",
  ])
    assert(!discordConfigSchema.safeParse({ ...good, [field]: "" }).success);
  assert.throws(() => new LuxDiscordAPI("http://remote.test", good.luxToken));
  assert.throws(() => new LuxDiscordAPI("https://u:p@lux.test", good.luxToken));
  assert.throws(
    () => new LuxDiscordAPI("https://lux.test/path", good.luxToken),
  );
});

test("history recovery includes all pages and stops without skipping an oversized gap", async () => {
  const messages = Array.from({ length: 230 }, (_, i) => ({
    id: String(1000 + i),
    content: "",
    author: { id: "owner" },
  })).reverse();
  const pages: string[] = [];
  const recovered = await discordHistory(async (query) => {
    pages.push(query.toString());
    return messages
      .filter((m) =>
        query.has("before")
          ? BigInt(m.id) < BigInt(query.get("before")!)
          : BigInt(m.id) > BigInt(query.get("after")!),
      )
      .slice(0, 100);
  }, "999");
  assert.equal(recovered.length, 230);
  assert.equal(new Set(recovered.map((m) => m.id)).size, 230);
  assert.equal(pages.length, 3);
  await assert.rejects(
    discordHistory(async () => messages.slice(0, 100), "999"),
    /recovery limit/,
  );
});

test("long project lists fit Discord text limits and link to the full list", async () => {
  const { renderDiscord } = await import("../src/discord-components.ts");
  const { projectSchema } = await import("../src/domain.ts");
  const projects = Array.from({ length: 20 }, (_, i) => ({
    ...projectSchema.parse({
      origin: `https://${Array(4).fill("a".repeat(60)).join(".")}.com`,
    }),
    id: String(i),
    createdAt: new Date().toISOString(),
  }));
  const payload = renderDiscord(
    { text: "Projects", card: { kind: "projects", projects } },
    "https://lux.test",
    "projects-check",
  );
  const card = payload.components[0];
  assert(card);
  const parts = card.components;
  const content = parts
    .filter((part) => part.type === 10)
    .map((part) => part.content)
    .join("");
  assert(content.length <= 4000);
  assert.equal(content.split("https://").length - 1, 10);
  assert.match(content, /Showing 10 of 20 projects/);
  assert.match(JSON.stringify(parts), /Manage projects/);
});

test("native cards preserve findings, scope, coverage and durable delivery receipts", async () => {
  const { renderDiscord, hasDiscordReceipt, decodeDiscordResponse } =
    await import("../src/discord-components.ts");
  const agent = {
    ...createInput("https://target.test/login | Login | Test the form").agent,
    mode: "first" as const,
    id: agentId,
    projectId,
    createdAt: new Date().toISOString(),
  };
  const run = {
    id: runId,
    agentId,
    state: "completed",
    actions: 2,
    snapshot: { agent },
    createdAt: new Date().toISOString(),
  } as RunReport["run"];
  const report = {
    run,
    findings: [
      {
        id: projectId,
        severity: "high",
        title: "Wrong total @everyone",
        expected: "10",
        actual: "9",
        status: "confirmed",
      },
    ],
    coverage: [{ status: "planned" }],
    resources: [{ state: "pending" }],
    worker: { state: "retired" },
  } as RunReport;
  const payload = renderDiscord(
    { text: "", card: { kind: "run", run, report } },
    "https://lux.test",
    "end-123",
  );
  assert.equal(payload.flags, 32768);
  assert(!("content" in payload));
  const encoded = JSON.stringify(payload);
  assert.match(encoded, /1 confirmed bug/);
  assert.match(encoded, /1 untested/);
  assert.match(encoded, /1 resources outstanding/);
  assert(!encoded.includes("Verify fix"));
  assert(!encoded.includes("Wrong total"));
  assert(!encoded.includes("@everyone"));
  assert(hasDiscordReceipt(payload, "end-123"));
  assert(!hasDiscordReceipt(payload, "end-456"));
  assert(
    hasDiscordReceipt({ content: "Legacy\nReference: end-123" }, "end-123"),
  );
  assert.deepEqual(decodeDiscordResponse("Old response"), {
    text: "Old response",
  });
  assert.deepEqual(
    decodeDiscordResponse(
      JSON.stringify({ text: "New", card: { kind: "help" } }),
    ),
    { text: "New", card: { kind: "help" } },
  );
  for (const state of [
    "queued",
    "running",
    "pausing",
    "paused",
    "stopping",
    "cleaning",
    "blocked",
    "failed",
    "stopped",
    "completed",
  ] as const) {
    const output = renderDiscord(
      {
        text: "",
        card: {
          kind: "run",
          run: { ...run, state },
          report: { ...report, worker: { state: "active" } },
        },
      },
      "https://lux.test",
      "ack-1",
    );
    const data = JSON.stringify(output);
    assert.equal(
      data.includes('"label":"Run again"'),
      ["completed", "stopped"].includes(state),
    );
    assert.equal(
      data.includes('"label":"Resume"'),
      ["paused", "blocked"].includes(state),
    );
  }
  const fixPayload = renderDiscord(
    {
      text: "",
      card: {
        kind: "run",
        run: {
          ...run,
          state: "verifying",
          fixCheck: { findingId: projectId } as NonNullable<
            typeof run.fixCheck
          >,
        },
      },
    },
    "https://lux.test",
    "fix-1",
  );
  const instruction = fixPayload.components[0]!.components.filter(
    (c) => c.type === 1,
  )
    .flatMap((c) => c.components)
    .find(
      (c) =>
        c.type === 2 &&
        "custom_id" in c &&
        c.custom_id === `lux:message:${runId}`,
    );
  assert(instruction && "disabled" in instruction && instruction.disabled);
  const help = renderDiscord(
    { text: "", card: { kind: "help" } },
    "https://lux.test",
    "help-1",
  );
  assert.match(JSON.stringify(help), /Create agent/);
  const card = renderDiscord(
    { text: "", card: { kind: "agent", agent, origin: "https://target.test" } },
    "https://lux.test",
    "agent-1",
  );
  assert.match(JSON.stringify(card), /GET\/HEAD/);
  assert.doesNotMatch(
    JSON.stringify(card),
    /Manual runs only|scheduled runs completed/,
  );
});

test("forms and menus route through command validation and preserve explicit budgets", async () => {
  const { componentCommand, modalCommand, discordModal, secretInput } =
    await import("../src/discord-components.ts");
  assert.equal(componentCommand(`lux:start:${agentId}`), `start ${agentId}`);
  assert.equal(
    componentCommand("lux:select-agents", [agentId]),
    `agent ${agentId}`,
  );
  assert.equal(componentCommand("lux:agents:2"), "agents 2");
  for (const id of [
    "lux:start:bad",
    "other:limits",
    "lux:agents:-1",
    "lux:stop:bad",
    "lux:limits:extra",
    `lux:start:${agentId}:extra`,
  ])
    assert.throws(() => componentCommand(id));
  assert.throws(() => componentCommand("lux:select-runs", [runId, agentId]));
  const fields: Record<string, string> = {
    url: "https://target.test/login",
    name: "Login",
    task: "Check | the form",
    minutes: "2",
    actions: "5",
    findings: "1",
  };
  const get = (id: string) => fields[id]!;
  const command = modalCommand("lux:form-create", get);
  assert.equal(
    createInput(parseDiscordCommand(command).argument).agent.task,
    fields.task,
  );
  const patch = modalCommand(`lux:form-edit:${agentId}`, get);
  assert.match(patch, /"maxMinutes":2/);
  assert(!patch.includes("rules"));
  fields.minutes = "2400";
  assert.throws(() => modalCommand(`lux:form-edit:${agentId}`, get));
  fields.name = "Unsafe | name";
  assert.throws(() => modalCommand("lux:form-create", get));
  assert(secretInput("password=abcdef"));
  assert(
    secretInput(
      'api PUT /projects/id/login-credentials {"username":"test","password":"abcdef"}',
    ),
  );
  assert(!secretInput("Check login errors"));
  for (const action of ["create", "message", "edit"] as const) {
    const agent = {
      ...createInput("https://target.test | Login | Check login").agent,
      id: agentId,
      projectId,
      createdAt: "today",
    };
    const modal = discordModal(
      action,
      action === "create" ? undefined : agentId,
      agent,
    ).toJSON();
    assert(modal.components.length <= 5);
    assert(modal.components.every((c) => c.type === 18));
  }
});

test("agent menus paginate and repeated start controls remain consumed after restart and pruning", async () => {
  const { renderDiscord } = await import("../src/discord-components.ts");
  const base = {
    ...createInput("https://target.test | Agent | Task").agent,
    projectId,
    createdAt: "today",
  };
  const agents = Array.from({ length: 26 }, (_, i) => ({
    ...base,
    id: String(i),
    name: `Agent ${i}`,
  }));
  const api = {
    origin: "https://lux.test",
    async request<T>() {
      return { projects: [], agents, runs: [] } as T;
    },
  };
  const first = await executeDiscordCommand(
    api,
    parseDiscordCommand("agents 0"),
    "first",
  );
  const second = await executeDiscordCommand(
    api,
    parseDiscordCommand("agents 1"),
    "second",
  );
  assert(first.card?.kind === "agents" && first.card.agents.length === 25);
  assert(second.card?.kind === "agents" && second.card.agents.length === 1);
  const encoded = JSON.stringify(renderDiscord(second, api.origin, "ack-1"));
  assert.match(encoded, /2 of 2/);
  const dir = mkdtempSync(join(tmpdir(), "lux-components-"));
  try {
    const path = join(dir, "state.sqlite");
    let store = new DiscordStore(path, "owner");
    assert(
      store.add(
        "interaction1",
        `start ${agentId}`,
        1,
        "source",
        "stable-button-key",
      ),
    );
    store.reply("interaction1", "card");
    store.finish("interaction1", JSON.stringify(first), runId);
    store.delivered("interaction1");
    store.progress("interaction1", "running");
    store.close();
    store = new DiscordStore(path, "owner");
    assert.equal(store.watches()[0]?.progress_id, "card");
    assert.equal(store.watches()[0]?.last_state, "running");
    store.refreshProgress("card");
    assert.equal(store.watches()[0]?.last_state, null);
    store.notified("interaction1", "final");
    store.prune();
    assert(
      !store.add(
        "interaction2",
        `start ${agentId}`,
        Date.now(),
        "source",
        "stable-button-key",
      ),
    );
    assert(
      store.add(
        "interaction3",
        `start ${agentId}`,
        Date.now(),
        "new-source",
        "new-button-key",
      ),
    );
    store.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("run menus use the public summary contract without a private snapshot", async () => {
  const { renderDiscord } = await import("../src/discord-components.ts");
  const api = {
    origin: "https://lux.test",
    async request<T>() {
      return {
        projects: [],
        agents: [],
        runs: [
          {
            id: runId,
            state: "completed",
            agentName: "Saved run",
            createdAt: "2026-09-14T19:00:00Z",
          },
        ],
      } as T;
    },
  };
  const result = await executeDiscordCommand(
    api,
    parseDiscordCommand("runs"),
    "menu",
  );
  const payload = renderDiscord(result, api.origin, "ack-menu");
  assert.match(JSON.stringify(payload), /Saved run/);
  assert.match(JSON.stringify(payload), /lux:status:/);
});

// Last-used selection must use saved run identity, skip deleted agents, remain
// read-only, and preserve a way to choose another agent and recover delivery.
test("Discord opens the last-used saved agent and keeps the full list reachable", async () => {
  const agents = [
    {
      ...createInput("https://target.test | First | Test first").agent,
      id: agentId,
      projectId,
      createdAt: "2026-01-01",
    },
    {
      ...createInput("https://target.test | Recent | Test recent").agent,
      id: runId,
      projectId,
      createdAt: "2026-01-02",
    },
  ];
  const api = {
    origin: "https://lux.test",
    async request<T>(path: string, method = "GET"): Promise<T> {
      assert.equal(method, "GET");
      assert.equal(path, "/state");
      return {
        agents,
        projects: [{ id: projectId, origin: "https://target.test" }],
        runs: [
          { agentId: "deleted", createdAt: "2026-11-22T15:00:00Z" },
          { agentId: agentId, createdAt: "2026-11-22T14:00:00Z" },
          { agentId: runId, createdAt: "2026-11-21T14:00:00Z" },
        ],
      } as T;
    },
  };
  const result = await executeDiscordCommand(
    api,
    parseDiscordCommand("agents"),
    "recent-1",
  );
  assert(result.card?.kind === "chat-preview");
  assert.equal(result.card.agent.id, agentId);
  const { renderDiscord, componentCommand, hasDiscordReceipt } =
    await import("../src/discord-components.ts");
  const payload = renderDiscord(result, api.origin, "recent-1");
  assert.match(JSON.stringify(payload), /Choose another/);
  assert(hasDiscordReceipt(payload, "recent-1"));
  assert.equal(componentCommand("lux:choose-agent:recent-1"), "agents 0");
  const list = await executeDiscordCommand(
    api,
    parseDiscordCommand("agents 0"),
    "list-1",
  );
  assert.equal(list.card?.kind, "agents");
});

// Compact reviews must keep spending context, a deliberate Start, native settings,
// and delivery recovery even after removing an unrelated cancel control.
test("Compact agent reviews show limits and keep settings as a receipt-bearing control", async () => {
  const { renderDiscord, componentCommand, hasDiscordReceipt } =
    await import("../src/discord-components.ts");
  const result = {
    text: "",
    card: {
      kind: "chat-preview" as const,
      agent: {
        id: agentId,
        name: "Sign-in",
        target: "https://target.test",
        task: "Test sign-in.",
        maxMinutes: 15,
        maxCostCents: 25,
        revision: "123456789abc",
      },
      messageId: "123456789012345678",
      editable: true,
    },
  };
  const payload = renderDiscord(result, "https://lux.test", "review-1");
  const json = JSON.stringify(payload);
  assert.match(json, /### Sign-in/);
  assert(!json.includes("### Start"));
  assert.match(json, /15 minutes/);
  assert.match(json, /0.25/);
  assert.match(
    json,
    /Lux stops the run at this cost[.] Late usage can add more[.]/,
  );
  assert.match(json, /Start run/);
  assert.match(json, /Advanced settings/);
  assert(!json.includes('"label":"Cancel"'));
  assert(hasDiscordReceipt(payload, "review-1"));
  assert.equal(
    componentCommand(`lux:settings:${agentId}:review-1`),
    `settings ${agentId}`,
  );
  assert.throws(() => componentCommand(`lux:settings:bad:review-1`));
});

// Run history must keep long names readable, use native local timestamps, retain
// filters across pages, reject invalid date zones, and recover saved searches.
test("Recent runs are visible and saved searches preserve date zone and pagination", async () => {
  const { renderDiscord, componentCommand, discordModal, modalCommand } =
    await import("../src/discord-components.ts");
  const runs = Array.from({ length: 8 }, (_, i) => ({
    id: `0000000${i}-0000-4000-8000-000000000000`,
    agentName: "Long run " + "name ".repeat(25) + i,
    state: "stopped",
    createdAt: `2026-11-22T0${i}:30:00Z`,
  }));
  const api = {
    origin: "https://lux.test",
    async request<T>(path: string) {
      assert.equal(path, "/state");
      return { agents: [], projects: [], runs } as T;
    },
  };
  const list = await executeDiscordCommand(
    api,
    parseDiscordCommand("runs"),
    "runs-1",
  );
  assert(list.card?.kind === "runs");
  assert.equal(list.card.runs.length, 5);
  assert.equal(list.card.runs[0]!.id, runs[7]!.id);
  const json = JSON.stringify(renderDiscord(list, api.origin, "runs-1"));
  assert.match(json, /Open run/);
  assert.match(json, /<t:/);
  assert(!json.includes("select-runs"));
  const form = discordModal("find-runs").toJSON();
  const command = modalCommand(
    form.custom_id,
    (id) =>
      ({
        query: "Long run",
        date: "2026-11-21",
        timeZone: "America/New_York",
      })[id]!,
  );
  const filtered = await executeDiscordCommand(
    api,
    parseDiscordCommand(command),
    "query-1",
  );
  assert(filtered.card?.kind === "runs");
  assert.equal(filtered.card.total, 5);
  const store = new DiscordStore(":memory:", "runs-test");
  store.add("query-1", command, Date.now());
  store.finish("query-1", "done");
  const next = componentCommand("lux:runs-query:query-1:1", [], (id) =>
    store.command(id),
  );
  assert.match(next, /America\/New_York/);
  const page = await executeDiscordCommand(
    api,
    parseDiscordCommand(next),
    "query-2",
  );
  assert(page.card?.kind === "runs");
  assert.equal(page.card.total, 5);
  assert.throws(
    () =>
      componentCommand("lux:runs-query:missing:1", [], (id) =>
        store.command(id),
      ),
    /expired/,
  );
  assert.throws(() =>
    componentCommand("lux:runs-query:query-1:-1", [], (id) =>
      store.command(id),
    ),
  );
  await assert.rejects(
    executeDiscordCommand(
      api,
      parseDiscordCommand('runs-search {"date":"2026-02-31"}'),
      "bad",
    ),
  );
  await assert.rejects(
    executeDiscordCommand(
      api,
      parseDiscordCommand('runs-search {"timeZone":"Invalid/Zone"}'),
      "bad",
    ),
  );
  store.close();
});

// Live cards must show saved public activity only, preserve unknown-cost honesty,
// avoid clock-driven duplicate edits, and open history in the owned run thread.
test("Live run cards show the latest three recorded actions with complete thread history", async () => {
  const { renderDiscord, componentCommand } =
    await import("../src/discord-components.ts");
  const agent = {
    ...createInput("https://target.test | Sign-in | Test sign-in").agent,
    id: agentId,
    projectId,
    createdAt: "2026-11-22T12:00:00Z",
  };
  const run = {
    id: runId,
    agentId,
    state: "running",
    actions: 4,
    snapshot: { agent },
    createdAt: "2026-11-22T12:00:00Z",
  } as RunReport["run"];
  const events = Array.from({ length: 4 }, (_, i) => ({
    id: `event-${i}`,
    runId,
    createdAt: `2026-11-22T12:0${i}:00Z`,
    message: `Recorded action ${i}`,
    details: {
      tool: "browser" as const,
      phase: "explore" as const,
      outcome: "recorded" as const,
      evidenceIds: [],
    },
  }));
  const report: RunReport = {
    run,
    findings: [],
    coverage: [],
    resources: [],
    worker: { state: "active" },
    events,
    cost: { totalEstimatedMicros: 180000, meteringUnknown: false },
    threadUrl:
      "https://discord.com/channels/111111111111111111/222222222222222222",
  };
  const payload = renderDiscord(
    { text: "", card: { kind: "run", run, report } },
    "https://lux.test",
    "live-1",
  );
  const json = JSON.stringify(payload);
  assert.match(json, /Recent activity/);
  assert.match(json, /Recorded action 3/);
  assert(!json.includes("Recorded action 0"));
  assert.match(json, /0.18/);
  assert.match(json, /Open activity/);
  assert.equal(
    JSON.stringify(
      renderDiscord(
        { text: "", card: { kind: "run", run, report } },
        "https://lux.test",
        "live-1",
      ),
    ),
    json,
  );
  const unknown = JSON.stringify(
    renderDiscord(
      {
        text: "",
        card: {
          kind: "run",
          run,
          report: {
            ...report,
            cost: { totalEstimatedMicros: 0, meteringUnknown: true },
          },
        },
      },
      "https://lux.test",
      "live-2",
    ),
  );
  assert.match(unknown, /Cost unavailable/);
  assert(!unknown.includes("0.00"));
  const command = componentCommand(`lux:activity:${runId}:0`);
  const api = {
    origin: "https://lux.test",
    async request<T>(path: string) {
      assert.equal(path, `/runs/${runId}`);
      return report as T;
    },
  };
  const history = await executeDiscordCommand(
    api,
    parseDiscordCommand(command),
    "history-1",
  );
  assert.equal(history.channelId, "222222222222222222");
  const all = JSON.stringify(renderDiscord(history, api.origin, "history-1"));
  assert.match(all, /Recorded action 0/);
  assert(
    allowedMessage(
      { guildId: "guild", channelId: "parent", userId: "owner" },
      {
        guildId: "guild",
        channelId: "thread",
        parentId: "parent",
        author: { id: "owner", bot: false },
      },
    ),
  );
  assert(
    !allowedMessage(
      { guildId: "guild", channelId: "parent", userId: "owner" },
      {
        guildId: "guild",
        channelId: "thread",
        parentId: "parent",
        author: { id: "other", bot: false },
      },
    ),
  );
});

test("Completed run cards stay compact and finish in the original message", async () => {
  const { renderDiscord } = await import("../src/discord-components.ts");
  const run = {
    id: runId,
    agentId,
    state: "completed",
    snapshot: {
      agent: {
        ...createInput("https://target.test | Sign-in | Check sign-in").agent,
        id: agentId,
      },
    },
    createdAt: "2026-11-22T12:00:00Z",
  } as RunReport["run"];
  const report: RunReport = {
    run,
    findings: [],
    coverage: [],
    resources: [],
    worker: { state: "retired" },
    threadUrl:
      "https://discord.com/channels/111111111111111111/222222222222222222",
  };
  const json = JSON.stringify(
    renderDiscord(
      { text: "", card: { kind: "run", run, report } },
      "https://lux.test",
      "done",
    ),
  );
  assert.match(json, /Open run thread/);
  assert.match(json, /No issues found in this run/);
  assert(!json.includes("0 checks passed"));
  for (const deleted of [false, true]) {
    const store = new DiscordStore(":memory:", "completion");
    store.add("start", "start " + agentId);
    store.finish("start", "{}", runId);
    store.reply("start", "original");
    let edits = 0,
      sends = 0;
    await deliverDiscordWatch(
      store,
      store.watches()[0]!,
      report,
      "https://lux.test",
      {
        async edit(id) {
          assert.equal(id, "original");
          edits++;
          if (deleted)
            throw Object.assign(new Error("Deleted"), { code: 10008 });
        },
        async send() {
          sends++;
          return "replacement";
        },
      },
    );
    assert.equal(edits, 1);
    assert.equal(sends, deleted ? 1 : 0);
    assert.equal(store.watches().length, 0);
    store.close();
  }
});

test("Findings open inside the original thread with reproduction and evidence on demand", async () => {
  const { renderDiscord, componentCommand } =
    await import("../src/discord-components.ts");
  const run = {
    id: runId,
    agentId,
    state: "completed",
    snapshot: { agent: { name: "Checkout" } },
  } as RunReport["run"];
  const finding = {
    id: projectId,
    runId,
    title: "Total drops shipping",
    severity: "high",
    status: "confirmed",
    impact: "Customers pay the wrong total",
    steps: "Add a product, then select shipping",
    expected: "Shipping is included",
    actual: "Shipping disappears",
    suggestedFix: "Keep shipping in the total",
    evidenceIds: [agentId],
  } as RunReport["findings"][number];
  const report: RunReport = {
    run,
    findings: [finding, { ...finding, id: agentId, status: "suspected" }],
    coverage: [],
    resources: [],
    worker: null,
    threadUrl:
      "https://discord.com/channels/111111111111111111/222222222222222222",
  };
  const api = {
    origin: "https://lux.test",
    async request<T>(path: string) {
      assert.equal(path, `/runs/${runId}`);
      return report as T;
    },
  };
  const result = await executeDiscordCommand(
    api,
    parseDiscordCommand(componentCommand(`lux:findings:${runId}:0`)),
    "find-1",
  );
  assert.equal(result.channelId, "222222222222222222");
  const json = JSON.stringify(renderDiscord(result, api.origin, "find-1"));
  for (const content of [
    finding.impact!,
    finding.steps,
    finding.expected,
    finding.suggestedFix!,
    "View evidence",
    "Verify fix",
    "Next finding",
  ])
    assert(json.includes(content));
  assert(json.includes(`/#finding/${finding.id}`));
  const { hasDiscordReceipt } = await import("../src/discord-components.ts");
  const { createHash } = await import("node:crypto");
  const finalReceipt = createHash("sha256")
    .update(`${runId}:final`)
    .digest("hex")
    .slice(0, 25);
  assert(
    hasDiscordReceipt(
      renderDiscord(result, api.origin, "find-1"),
      finalReceipt,
    ),
  );
  const next = await executeDiscordCommand(
    api,
    parseDiscordCommand(componentCommand(`lux:findings:${runId}:1`)),
    "find-2",
  );
  assert.match(
    JSON.stringify(renderDiscord(next, api.origin, "find-2")),
    /Suggested fix/,
  );
});

test("Blocked run cards show recovery controls only when the backend supports them", async () => {
  const { renderDiscord, componentCommand } =
    await import("../src/discord-components.ts");
  const run = {
    id: runId,
    agentId,
    state: "blocked",
    error: "Sign-in expired",
    snapshot: { agent: { name: "Checkout", mode: "first" } },
  } as RunReport["run"];
  const render = (worker: string, mode = "first") =>
    JSON.stringify(
      renderDiscord(
        {
          text: "",
          card: {
            kind: "run",
            run: {
              ...run,
              snapshot: {
                ...run.snapshot,
                agent: { ...run.snapshot.agent, mode: mode as "first" },
              },
            },
            report: {
              run,
              findings: [],
              coverage: [],
              resources: [],
              worker: { state: worker },
            },
          },
        },
        "https://lux.test",
        "blocked",
      ),
    );
  const active = render("active");
  assert.match(active, /Sign-in expired/);
  assert.match(active, /Update access/);
  assert.match(active, /Resume/);
  assert(!active.includes("Close run"));
  assert(!active.includes("checks passed"));
  const retired = render("retired");
  assert.match(retired, /Close run/);
  assert.match(retired, /does not verify cleanup/);
  assert(!retired.includes('"label":"Resume"'));
  assert(!render("active", "vanilla").includes('"label":"Resume"'));
  assert(!render("retired", "vanilla").includes("Close run"));
  assert.equal(componentCommand(`lux:close:${runId}`), `close ${runId}`);
});

test("Failed runs preserve findings and review the next target before retrying", async () => {
  const { renderDiscord, componentCommand } =
    await import("../src/discord-components.ts");
  const run = {
    id: runId,
    agentId,
    state: "failed",
    error: "Worker could not connect",
    snapshot: { agent: { name: "Checkout", mode: "first" } },
  } as RunReport["run"];
  const report = {
    run,
    findings: (["confirmed", "unresolved"] as const).map((status) => ({
      status,
      id: projectId,
      runId,
      projectId,
      title: "Saved issue",
      severity: "high",
      surface: "https://target.test",
      expected: "Correct result",
      actual: "Wrong result",
      steps: "Open checkout",
      basis: "Recorded behavior",
      evidenceIds: [],
      fingerprint: "checkout",
      createdAt: "2026-11-22T12:00:00Z",
    })),
    resources: [
      {
        id: agentId,
        runId,
        state: "pending",
        label: "Test account",
        method: "DELETE",
        url: "https://target.test/account",
        verifyUrl: "https://target.test/account",
        absentStatus: 404,
        identity: "test",
        contextId: projectId,
        phase: "explore",
        createdAt: "2026-11-22T12:00:00Z",
      },
    ],
    coverage: [],
    worker: { state: "retired" },
  } as RunReport;
  const json = JSON.stringify(
    renderDiscord(
      { text: "", card: { kind: "run", run, report } },
      "https://lux.test",
      "failed",
    ),
  );
  for (const content of [
    "Worker could not connect",
    "2 saved findings",
    "1 resources outstanding",
    "Review retry",
    "Open findings",
  ])
    assert(json.includes(content));
  assert(!json.includes('"label":"Run again"'));
  assert(!json.includes("checks passed"));
  assert.equal(componentCommand(`lux:agent:${agentId}`), `agent ${agentId}`);
  const agent = {
    ...createInput("https://target.test | Checkout | Check totals").agent,
    id: agentId,
    projectId,
  };
  let writes = 0;
  const review = await executeDiscordCommand(
    {
      origin: "https://lux.test",
      async request<T>(path: string, method?: string) {
        if (method && method !== "GET") writes++;
        return (
          path.startsWith("/agents/")
            ? agent
            : { id: projectId, origin: "https://target.test" }
        ) as T;
      },
    },
    parseDiscordCommand(`agent ${agentId}`),
    "retry-review",
  );
  assert.equal(writes, 0);
  assert.equal(review.card?.kind, "chat-preview");
});
