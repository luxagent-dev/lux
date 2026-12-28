import { test } from "node:test";
import assert from "node:assert/strict";
import { createHmac, randomUUID } from "node:crypto";
import { chatAlert } from "../src/outgoing-webhook.ts";
import { parseSlackAction } from "../src/slack-interaction.ts";

test("native chat alerts keep links, mentions, and fix controls scoped", () => {
  process.env.APP_ORIGIN = "https://luxagent.dev";
  process.env.SLACK_SIGNING_SECRET = "test-signing-secret";
  const webhookId = randomUUID(),
    findingId = randomUUID();
  const finding = {
    id: findingId,
    occurrenceId: findingId,
    url: `https://luxagent.dev/#finding/${findingId}`,
    title: "Bad <@everyone> *login*",
    severity: "high" as const,
    status: "confirmed" as const,
    surface: "/login",
    expected: "Access denied",
    basis: "Policy",
    actual: "Access granted",
    reproduction: "Send a request",
    verification: undefined,
  };
  const event = {
    id: randomUUID(),
    type: "finding.confirmed",
    createdAt: new Date().toISOString(),
    finding,
    run: { id: randomUUID() },
    project: {
      id: randomUUID(),
      name: "Customer site",
      origin: "https://example.com",
    },
  };
  const suggested = {
    ...event,
    type: "finding.suspected" as const,
    finding: {
      ...finding,
      url: "https://luxagent.dev/northwind/finding/NOR-12",
      status: "suspected" as const,
      impact: "Customers cannot sign in.",
      suggestedFix: "Return the saved session after successful sign-in.",
    },
  };
  for (const kind of ["slack", "discord"] as const) {
    const rendered = JSON.stringify(
      chatAlert(
        {
          id: webhookId,
          kind,
          oauth_managed: false,
          connected_user_id: null,
          slack_team_id: null,
          slack_channel_id: null,
        },
        suggested,
        "",
      ),
    );
    assert(rendered.includes(suggested.finding.impact));
    assert(rendered.includes(suggested.finding.url), kind);
    assert.equal(
      rendered.includes(suggested.finding.suggestedFix),
      kind === "slack",
    );
    assert(!rendered.includes("Suspected issue"));
  }
  const slack = chatAlert(
    {
      id: webhookId,
      kind: "slack",
      oauth_managed: true,
      connected_user_id: "U123",
      slack_team_id: "T123",
      slack_channel_id: "C123",
    },
    event,
    `${finding.title}\n${finding.url}`,
    "U123",
  ) as {
    text: string;
    blocks: any[];
    unfurl_links: boolean;
    unfurl_media: boolean;
  };
  assert.match(slack.text, /<@U123>/);
  assert.equal(
    slack.blocks[0].text.text,
    `*<https://luxagent.dev/#finding/${findingId}|Bug found>*`,
  );
  assert.equal(slack.unfurl_links, false);
  assert.equal(slack.unfurl_media, false);
  assert.equal(slack.blocks.length, 4);
  assert.match(slack.blocks[1].text.text, /<@U123>/);
  assert.match(slack.blocks[1].text.text, /&lt;@everyone&gt;/);
  assert.equal(
    slack.blocks.at(-1).elements[0].value,
    `${webhookId}:${findingId}`,
  );
  assert.deepEqual(slack.blocks.at(-1).elements[0].visible_to_user_ids, [
    "U123",
  ]);
  const manualRow = {
    id: webhookId,
    kind: "slack" as const,
    oauth_managed: false,
    connected_user_id: null,
    slack_team_id: null,
    slack_channel_id: null,
  };
  const manual = chatAlert(manualRow, event, finding.title) as {
    blocks: any[];
  };
  assert(!manual.blocks.some((block) => block.type === "actions"));
  const failed = chatAlert(
    manualRow,
    {
      id: randomUUID(),
      type: "run.failed",
      createdAt: new Date().toISOString(),
      run: { id: event.run.id },
      summary: "Run failed: 1sc signed-in first bug.",
    },
    "Run failed: 1sc signed-in first bug.",
  ) as { blocks: any[] };
  assert.equal(
    failed.blocks[0].text.text,
    `*<https://luxagent.dev/#run/${event.run.id}|Run failed>*`,
  );
  assert.equal(failed.blocks.length, 2);
  const discord = chatAlert(
    {
      id: webhookId,
      kind: "discord",
      oauth_managed: true,
      connected_user_id: "123456789012345678",
      slack_team_id: null,
      slack_channel_id: null,
    },
    event,
    finding.title,
    "123456789012345678",
  ) as any;
  assert.equal(discord.flags, 32768);
  assert.deepEqual(discord.allowed_mentions, {
    parse: [],
    users: ["123456789012345678"],
  });
  assert.equal(discord.components[1].components[0].label, "View evidence");
  assert(!JSON.stringify(discord).includes("Verify fix"));
  assert.equal(discord.username, "Lux");
});

test("Slack action requires a fresh signed request before reading its input", async () => {
  process.env.SLACK_SIGNING_SECRET = "test-signing-secret";
  const payload = {
    type: "block_actions",
    user: { id: "U123" },
    team: { id: "T123" },
    channel: { id: "C123" },
    container: { message_ts: "123.456" },
    response_url: "https://hooks.slack.com/actions/T123/secret",
    actions: [
      { action_id: "lux_verify_fix", value: `${randomUUID()}:${randomUUID()}` },
    ],
  };
  const body = new URLSearchParams({
    payload: JSON.stringify(payload),
  }).toString();
  const timestamp = String(Math.floor(Date.now() / 1000));
  const signature = `v0=${createHmac("sha256", process.env.SLACK_SIGNING_SECRET)
    .update(`v0:${timestamp}:${body}`)
    .digest("hex")}`;
  const request = (value: string, time = timestamp) =>
    new Request("https://luxagent.dev/api/integrations/slack/actions", {
      method: "POST",
      headers: {
        "x-slack-request-timestamp": time,
        "x-slack-signature": signature,
      },
      body: value,
    });
  const action = await parseSlackAction(request(body));
  assert.equal(action.input.userId, "U123");
  assert.equal(action.input.channelId, "C123");
  const startBody = new URLSearchParams({
    payload: JSON.stringify({
      ...payload,
      actions: [
        {
          action_id: "lux_chat_start",
          value: `${Math.floor(Date.now() / 1000)}.123456:${randomUUID()}:012345abcdef`,
        },
      ],
    }),
  }).toString();
  const startSignature = `v0=${createHmac("sha256", process.env.SLACK_SIGNING_SECRET).update(`v0:${timestamp}:${startBody}`).digest("hex")}`;
  const start = await parseSlackAction(
    new Request("https://luxagent.dev/api/integrations/slack/actions", {
      method: "POST",
      headers: {
        "x-slack-request-timestamp": timestamp,
        "x-slack-signature": startSignature,
      },
      body: startBody,
    }),
  );
  assert.equal(start.action, "start");
  assert.equal(start.input.messageId.endsWith(".123456"), true);
  await assert.rejects(parseSlackAction(request(body + "x")), /invalid/);
  await assert.rejects(
    parseSlackAction(request(body, String(Number(timestamp) - 301))),
    /expired/,
  );
});
