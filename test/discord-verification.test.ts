// Failures: a review starts paid work, duplicate confirmations create runs, the
// finding is overwritten, thread destination is lost, or an incomplete check says fixed.
import { test } from "node:test";
import assert from "node:assert/strict";
import { DiscordStore } from "../src/discord-store.ts";
import {
  executeDiscordCommand,
  parseDiscordCommand,
} from "../src/discord-commands.ts";
import type { RunReport } from "../src/discord-commands.ts";
import { componentCommand, renderDiscord } from "../src/discord-components.ts";
import {
  deliverDiscordWatch,
  deliverDiscordResponse,
  discordCommandSource,
} from "../src/discord-bot.ts";
const findingId = "11111111-1111-4111-8111-111111111111",
  runId = "22222222-2222-4222-8222-222222222222",
  sourceRunId = "33333333-3333-4333-8333-333333333333";
const revision = "a".repeat(24),
  thread = "222222222222222222";
test("Fix checks review before starting and update one new card in the original thread", async () => {
  const run = {
    id: runId,
    agentId: findingId,
    state: "queued",
    fixCheck: { findingId, sourceRunId },
    snapshot: {
      agent: { name: "Checkout", mode: "first" },
      project: { origin: "https://target.test" },
    },
    createdAt: new Date().toISOString(),
  } as RunReport["run"];
  const report: RunReport = {
    run,
    findings: [],
    coverage: [],
    resources: [],
    worker: { state: "active" },
    threadUrl: `https://discord.com/channels/111111111111111111/${thread}`,
  };
  let posts = 0;
  const api = {
    origin: "https://lux.test",
    async request<T>(
      path: string,
      method = "GET",
      body?: unknown,
      key?: string,
    ) {
      if (method === "POST") {
        posts++;
        assert.equal(path, `/findings/${findingId}/verify-fix`);
        assert.deepEqual(body, { revision });
        assert.match(key!, /run/);
        return run as T;
      }
      if (path === `/findings/${findingId}/verify-fix`)
        return {
          findingId,
          sourceRunId,
          revision,
          target: "https://target.test",
          name: "Checkout",
          maxMinutes: 10,
          maxActions: 40,
          maxCostCents: 25,
          threadUrl: report.threadUrl,
        } as T;
      assert.equal(path, `/runs/${runId}`);
      return report as T;
    },
  };
  const reviewCommand = `verify-fix ${findingId}`;
  assert.equal(
    discordCommandSource(reviewCommand, "finding-card", true),
    undefined,
  );
  const review = await executeDiscordCommand(
    api,
    parseDiscordCommand(reviewCommand),
    "review-1",
  );
  assert.equal(posts, 0);
  assert.equal(review.channelId, thread);
  const json = JSON.stringify(renderDiscord(review, api.origin, "review-1"));
  assert.match(json, /Start verification/);
  assert.match(json, /10 min/);
  assert.match(json, /0.25/);
  assert.match(json, /Lux stops the run at this cost/);
  const inbox = new DiscordStore(":memory:", "verification-review");
  inbox.add(
    "review",
    reviewCommand,
    Date.now(),
    undefined,
    undefined,
    "333333333333333333",
  );
  inbox.finish("review", JSON.stringify(review));
  assert.equal(inbox.next(), undefined);
  assert.equal(inbox.pendingResponses()[0]!.reply_id, null);
  let sent = 0;
  await deliverDiscordResponse(inbox, inbox.pendingResponses()[0]!, {
    async send(result) {
      sent++;
      assert.equal(result.channelId, thread);
      return "new-review";
    },
    async edit() {
      throw Error("Do not edit the original finding");
    },
  });
  assert.equal(sent, 1);
  assert.equal(inbox.pendingResponses().length, 0);
  inbox.close();
  const command = componentCommand(`lux:confirm-fix:${findingId}:${revision}`);
  assert.equal(
    discordCommandSource(command, "verification-card", true),
    "verification-card",
  );
  const started = await executeDiscordCommand(
    api,
    parseDiscordCommand(command),
    "confirm-1",
  );
  assert.equal(posts, 1);
  assert.equal(started.runId, runId);
  assert.equal(started.channelId, thread);
  const store = new DiscordStore(":memory:", "verify");
  store.add(
    "confirm",
    command,
    Date.now(),
    "verification-card",
    "one-confirmation",
  );
  assert.equal(
    store.add(
      "repeat",
      command,
      Date.now(),
      "verification-card",
      "one-confirmation",
    ),
    false,
  );
  store.finish("confirm", JSON.stringify(started), runId, started.channelId);
  await deliverDiscordWatch(
    store,
    store.watches()[0]!,
    {
      ...report,
      run: { ...run, state: "completed" },
      worker: { state: "retired" },
    },
    api.origin,
    {
      async edit() {
        throw Error("No card delivered yet");
      },
      async send() {
        throw Error("The initial review delivery still owns the one message");
      },
    },
  );
  store.reply("confirm", "verification-card");
  assert.equal(store.watches()[0]!.channel_id, thread);
  const done = {
    ...report,
    run: { ...run, state: "completed", fixResult: { status: "fixed" } },
    worker: { state: "retired" },
  } as RunReport;
  let edits = 0;
  await deliverDiscordWatch(store, store.watches()[0]!, done, api.origin, {
    async edit(id, result) {
      edits++;
      assert.equal(id, "verification-card");
      assert.equal(result.channelId, thread);
      const payload = JSON.stringify(
        renderDiscord(result, api.origin, "verify-done"),
      );
      assert.match(payload, /Fixed/);
      assert(!payload.includes("Run again"));
    },
    async send() {
      throw Error("Must update the verification message");
    },
  });
  assert.equal(edits, 1);
  assert.equal(store.watches().length, 0);
  store.close();
  const incomplete = JSON.stringify(
    renderDiscord(
      {
        text: "",
        card: {
          kind: "run",
          run: { ...done.run, state: "failed" },
          report: done,
        },
      },
      api.origin,
      "incomplete",
    ),
  );
  assert.match(incomplete, /Inconclusive/);
  assert(!incomplete.includes("Saved assertion passed"));
});
