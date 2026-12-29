import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import {
  chatAgentOption,
  chatAgentRevision,
  requestedAgent,
  startChatRun,
} from "../src/chat-run.ts";
import { slackChatHelp, slackChatPreview } from "../src/chat-preview.ts";
import { hasDiscordReceipt, renderDiscord } from "../src/discord-components.ts";
import { runSourceCosts } from "../src/costs.ts";
import type { PostgresStore } from "../src/postgres.ts";
import type { Agent, Project } from "../src/domain.ts";

test("chat requests select one saved agent without changing its task", () => {
  const id = randomUUID();
  assert.deepEqual(requestedAgent(`start ${id}`), { id });
  assert.deepEqual(requestedAgent("find a bug in my app"), { name: "my app" });
  assert.deepEqual(requestedAgent("test Checkout"), { name: "Checkout" });
  assert.deepEqual(requestedAgent("agents"), { all: true });
  assert.deepEqual(requestedAgent("run"), { all: true });
  assert.match(slackChatHelp, /@Lux agents/);
  assert.match(slackChatHelp, /@Lux test/);
  assert.throws(() => requestedAgent("create a new unlimited agent"));
  assert.throws(() => requestedAgent("start somebody-else"));
});

test("chat preview offers a Start control and stale requests cannot start", async () => {
  const agent = {
    id: randomUUID(),
    name: "1sc signed-in access check",
    target: "https://1sc.dev",
    task: "Check signed-in access.",
    maxMinutes: 5,
    maxCostCents: 100,
    revision: "012345abcdef",
  };
  const slack = slackChatPreview(agent, "1234567890.123456");
  assert.match(slack.text, /1sc signed-in access check/);
  assert.match(slack.text, /Projected cost limit: \$1\.00/);
  assert.match(
    slack.text,
    /Lux stops the run at this cost[.] Late usage can add more[.]/,
  );
  assert.doesNotMatch(slack.text, /estimated cost/i);
  assert.match(JSON.stringify(slack.blocks), /lux_chat_start/);
  const discord = renderDiscord(
    {
      text: "",
      card: { kind: "chat-preview", agent, messageId: "123456789012345678" },
    },
    "https://luxagent.dev",
    "test",
  );
  assert.match(
    JSON.stringify(discord.components),
    /lux:chat-start:123456789012345678/,
  );
  await assert.rejects(
    startChatRun({
      kind: "slack",
      userId: "U",
      workspaceId: "T",
      channelId: "C",
      messageId: "1234567890.123456",
    }),
    /Select an agent/,
  );
  await assert.rejects(
    startChatRun(
      {
        kind: "slack",
        userId: "U",
        workspaceId: "T",
        channelId: "C",
        messageId: "1234567890.123456",
      },
      undefined,
      agent.id,
      agent.revision,
    ),
    /expired/,
  );
});

// Preview failures: lost task/limits, unsafe link markup, changed controls, or
// lost delivery receipts could mislead approval or repeat a message after restart.
test("Discord approval separates the brief and limits without a Help row", () => {
  const messageId = "12345678901234567890";
  const agent = {
    id: randomUUID(),
    name: "Dailyο",
    target: "https://trainrot.vercel.app/",
    task: "Find any user facing bugs you can find",
    maxMinutes: 1440,
    maxCostCents: 100,
    revision: "012345abcdef",
  };
  const render = (changes = {}) =>
    renderDiscord(
      {
        text: "",
        card: {
          kind: "chat-preview",
          agent: { ...agent, ...changes },
          messageId,
        },
      },
      "https://luxagent.dev",
      `chat-${messageId}`,
    );
  const payload = render();
  const encoded = JSON.stringify(payload);
  assert.match(encoded, /### Dailyο/);
  assert.match(
    encoded,
    /\[trainrot\.vercel\.app\]\(https:\/\/trainrot\.vercel\.app\/\)/,
  );
  assert.match(encoded, /Find any user facing bugs you can find/);
  assert.match(encoded, /24 hours/);
  assert.match(encoded, /Projected cost limit/);
  assert.match(
    encoded,
    /Lux stops the run at this cost[.] Late usage can add more[.]/,
  );
  assert.doesNotMatch(encoded, /Estimated cost/);
  assert.match(encoded, /\$1\.00/);
  assert.doesNotMatch(encoded, /1440 minutes|Start agent|"Help"/);
  const parts = payload.components[0]!.components;
  const approval = parts.find((part) => part.type === 1);
  assert(approval);
  assert.deepEqual(
    approval.components.map((control) =>
      control.type === 2 && "label" in control ? control.label : undefined,
    ),
    ["Start run", "Cancel"],
  );
  assert.equal(parts.filter((part) => part.type === 1).length, 1);
  assert(
    hasDiscordReceipt({ components: payload.components }, `chat-${messageId}`),
  );
  assert(
    !hasDiscordReceipt(
      { components: payload.components },
      "chat-999999999999999999",
    ),
  );
  assert.match(JSON.stringify(render({ maxMinutes: 90 })), /1 hour 30 minutes/);
  assert.match(JSON.stringify(render({ maxMinutes: 1 })), /1 minute/);
  const missing = JSON.stringify(render({ maxCostCents: 0 }));
  assert.doesNotMatch(missing, /chat-start/);
  assert.match(missing, /Set run limits/);
  assert.match(missing, /chat-cancel/);
  const unsafe = JSON.stringify(
    render({
      name: "@everyone **Admin**",
      target: "https://example.test/a_(b)?q=[x]",
      task: "@everyone <script> **do this**",
    }),
  );
  assert.doesNotMatch(unsafe, /@everyone|<script>/);
  assert.match(unsafe, /example\.test\/a_%28b%29\?q=%5Bx%5D/);
});

test("legacy saved agents can appear in a stable preview", () => {
  const agent = {
    id: randomUUID(),
    name: "Legacy",
    task: "Check access.",
    maxCostCents: 0,
    lastRunAt: 1,
  } as Agent;
  const project = {
    id: randomUUID(),
    origin: "https://example.test",
    findingRevision: 1,
  } as Project;
  const revision = chatAgentRevision(agent, project);
  assert.match(revision, /^[a-f0-9]{12}$/);
  assert.equal(
    chatAgentRevision(
      { ...agent, lastRunAt: 2 },
      { ...project, findingRevision: 2 },
    ),
    revision,
  );
  assert.notEqual(
    chatAgentRevision({ ...agent, task: "Check billing." }, project),
    revision,
  );
  const option = chatAgentOption(agent, project);
  assert.equal(option.maxMinutes, 0);
  assert.equal(option.maxCostCents, 0);
  assert.equal(
    chatAgentOption(
      { ...agent, maxMinutes: 5, maxCostCents: undefined } as unknown as Agent,
      project,
    ).maxCostCents,
    0,
  );
  const slack = slackChatPreview(option, "1234567890.123456");
  assert.match(slack.text, /Set run limits/);
  assert.doesNotMatch(JSON.stringify(slack.blocks), /lux_chat_start/);
  const discord = renderDiscord(
    {
      text: "",
      card: {
        kind: "chat-preview",
        agent: option,
        messageId: "123456789012345678",
      },
    },
    "https://luxagent.dev",
    "test",
  );
  assert.doesNotMatch(JSON.stringify(discord.components), /chat-start/);
});

// Approval risks not all exercised by the database journey: arbitrary API
// decorations, nested object key order, or operational counters invalidate a
// review; filtering too broadly hides a real configuration or regression edit.
test("chat approval hashes saved configuration independently of presentation", () => {
  const agent = {
    id: randomUUID(),
    name: "Docs",
    task: "Check access.",
    model: "gpt-6.2-sol",
    maxCostCents: 25,
    maxMinutes: 15,
    rules: [
      {
        path: "/*",
        methods: ["GET", "HEAD"],
        effect: "resource",
        purpose: "test",
      },
    ],
  } as Agent;
  const project = {
    id: randomUUID(),
    origin: "https://example.test",
    mcps: [],
  } as unknown as Project;
  const revision = chatAgentRevision(agent, project);
  assert.equal(
    chatAgentRevision(
      {
        ...agent,
        canMoveUp: true,
        canMoveDown: false,
        projectOrigin: project.origin,
        latestRun: { state: "queued" },
        listOrder: 10,
        lastRunAt: 123,
        queuedStartError: "Previous request ended",
      } as Agent,
      { ...project, credentialNames: ["login"] } as Project,
    ),
    revision,
  );
  assert.equal(
    chatAgentRevision(
      {
        ...agent,
        rules: [
          {
            purpose: "test",
            effect: "resource",
            methods: ["GET", "HEAD"],
            path: "/*",
          },
        ],
      },
      project,
    ),
    revision,
  );
  for (const change of [
    { task: "Check billing." },
    { model: "gpt-6-luna" },
    { maxCostCents: 50 },
    { maxMinutes: 30 },
    { archivedAt: "2026-12-01T00:00:00Z" },
    { nativeRegression: { findingId: randomUUID() } },
    { rules: [{ ...agent.rules[0], methods: ["POST"] }] },
  ])
    assert.notEqual(
      chatAgentRevision({ ...agent, ...change } as Agent, project),
      revision,
    );
  assert.notEqual(
    chatAgentRevision(agent, { ...project, origin: "https://other.test" }),
    revision,
  );
  assert.notEqual(
    chatAgentRevision(agent, { ...project, notes: "New target instructions" }),
    revision,
  );
});

test("monthly source costs rate model sessions once and include worker use", async () => {
  const slack = randomUUID();
  const legacy = randomUUID();
  const queries: string[] = [];
  const store = {
    owner: "owner",
    async query(sql: string) {
      queries.push(sql);
      if (sql.includes("FROM lux_model_usage"))
        return {
          rows: [
            {
              run_id: slack,
              session_cost: 100,
              turn_cost: 120,
              markup_percent: 30,
            },
            {
              run_id: legacy,
              session_cost: 50,
              turn_cost: 40,
              markup_percent: 0,
            },
          ],
        };
      if (sql.includes("FROM lux_reservations"))
        return { rows: [{ run_id: slack, worker_estimated_usd_micros: 300 }] };
      if (sql.startsWith("SELECT id,jsonb_build_object("))
        return {
          rows: [
            {
              id: slack,
              data: {
                source: "slack",
                billing: { markupPercent: 30 },
                snapshot: { agent: { mode: "first" } },
              },
            },
            { id: legacy, data: { snapshot: { agent: { mode: "first" } } } },
          ],
        };
      return { rows: [] };
    },
  } as unknown as PostgresStore;
  const result = await runSourceCosts(store);
  assert.deepEqual(result.sources, [
    {
      source: "slack",
      runs: 1,
      modelEstimatedMicros: 156,
      workerEstimatedMicros: 300,
      sandboxEstimatedMicros: 0,
    },
    {
      source: "unattributed",
      runs: 1,
      modelEstimatedMicros: 50,
      workerEstimatedMicros: 0,
      sandboxEstimatedMicros: 0,
    },
  ]);
  assert.equal(queries.length, 3);
});
