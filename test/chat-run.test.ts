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
import { renderDiscord } from "../src/discord-components.ts";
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
  assert.match(slackChatHelp, /Start agent/);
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
  assert.match(slack.text, /\$1\.00/);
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
  assert.match(slack.text, /Set this agent's run limits/);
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

test("monthly source costs rate model sessions once and include worker use", async () => {
  const slack = randomUUID();
  const legacy = randomUUID();
  const queries: string[] = [];
  const store = {
    owner: "owner",
    async query(sql: string) {
      queries.push(sql);
      if (sql.includes("FROM lux_records WHERE"))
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
  assert.equal(queries.length, 4);
});
