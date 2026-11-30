// Failures: saving a modal enables paid runs, changed settings bypass review,
// cancel writes, cron loses its zone/caps, or a retry resets schedule admission.
import { test } from "node:test";
import assert from "node:assert/strict";
import { agentSchema, projectSchema } from "../src/domain.ts";
import type { Agent } from "../src/domain.ts";
import { agentForm, agentFormCommand } from "../src/discord-forms.ts";
import { componentCommand, renderDiscord } from "../src/discord-components.ts";
import {
  executeDiscordCommand,
  parseDiscordCommand,
} from "../src/discord-commands.ts";
const id = "11111111-1111-4111-8111-111111111111",
  projectId = "22222222-2222-4222-8222-222222222222";
test("Full cron settings review the actual schedule before explicit enable", async () => {
  let agent: Agent = {
    ...agentSchema.parse({
      name: "Checkout",
      task: "Check checkout",
      projectId,
      mode: "first",
      maxCostCents: 25,
      maxMinutes: 15,
      maxScheduledMinutes: 50,
    }),
    id,
    createdAt: new Date().toISOString(),
  };
  const project = {
    ...projectSchema.parse({ origin: "https://target.test" }),
    id: projectId,
    createdAt: agent.createdAt,
  };
  let writes = 0,
    expectedMatch: string | undefined;
  const api = {
    origin: "https://lux.test",
    async request<T>(
      path: string,
      method = "GET",
      body?: unknown,
      key?: string,
      headers?: Record<string, string>,
    ) {
      if (path.startsWith("/projects/")) return project as T;
      if (method === "PUT") {
        writes++;
        assert.match(key!, /schedule/);
        expectedMatch = headers?.["if-match"];
        assert.match(expectedMatch!, /^"[a-f0-9]{12}"$/);
        agent = { ...agent, ...agentSchema.parse(body) };
      }
      return agent as T;
    },
  };
  const modal = agentForm("timing", agent).toJSON();
  const fields: Record<string, string> = {
    cron: "0 9 * * 1-5",
    zone: "America/New_York",
    startAt: "2040-01-01T00:00:00Z",
    endAt: "2040-02-01T00:00:00Z",
    total: "4",
  };
  const saved = agentFormCommand(
    modal.custom_id,
    (key) => fields[key] || "",
    () => [],
  );
  const review = await executeDiscordCommand(
    api,
    parseDiscordCommand(saved),
    "cron-review",
  );
  assert.equal(writes, 0);
  assert.equal(agent.cronExpression, undefined);
  assert.equal(review.card?.kind, "schedule-review");
  assert.equal(
    review.card?.kind === "schedule-review" &&
      review.card.review.nextRuns.length,
    2,
  );
  const payload = renderDiscord(review, api.origin, "cron-review");
  const json = JSON.stringify(payload).replaceAll("\\", "");
  for (const content of [
    "Weekdays at 09:00",
    "America/New_York",
    "4 total",
    "15 min",
    "0.25",
    "Enable schedule",
    "Lux stops the run at this cost",
  ])
    assert(json.includes(content), content);
  const customIds: string[] = [];
  const visit = (value: unknown) => {
    if (!value || typeof value !== "object") return;
    const item = value as { custom_id?: string; components?: unknown[] };
    if (item.custom_id) customIds.push(item.custom_id);
    item.components?.forEach(visit);
  };
  visit(payload);
  const confirm = customIds.find((value) =>
    value.startsWith("lux:confirm-schedule:"),
  )!;
  assert(confirm.length <= 100);
  const apply = componentCommand(confirm, [], (key) =>
    key === "cron-review" ? saved : undefined,
  );
  const original = agent;
  agent = { ...agent, maxCostCents: 50 };
  await assert.rejects(
    executeDiscordCommand(api, parseDiscordCommand(apply), "stale"),
    /changed/,
  );
  assert.equal(writes, 0);
  agent = original;
  await executeDiscordCommand(api, parseDiscordCommand(apply), "apply");
  assert.equal(writes, 1);
  assert.equal(agent.cronExpression, fields.cron);
  assert.equal(agent.scheduleTimeZone, fields.zone);
  assert.equal(agent.maxScheduledRuns, 4);
  assert.equal(agent.scheduleEndAt, fields.endAt);
  const cancel = await executeDiscordCommand(
    api,
    parseDiscordCommand(`cancel-schedule ${id}`),
    "cancel",
  );
  assert.match(cancel.text, /not changed/);
  assert.equal(writes, 1);
  assert.throws(
    () => componentCommand(confirm, [], () => undefined),
    /expired|unavailable/i,
  );
});
