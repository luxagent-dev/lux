// Failures: a review starts paid work, duplicate confirmations create runs, the
// finding is overwritten, thread destination is lost, or an incomplete check says fixed.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  executeDiscordCommand,
  parseDiscordCommand,
} from "../src/discord-commands.ts";
import type { RunReport } from "../src/discord-commands.ts";
import { componentCommand, renderDiscord } from "../src/discord-components.ts";
import { editsCard } from "../src/discord-interactions.ts";
const findingId = "11111111-1111-4111-8111-111111111111",
  runId = "22222222-2222-4222-8222-222222222222",
  sourceRunId = "33333333-3333-4333-8333-333333333333";
const revision = "a".repeat(24),
  thread = "222222222222222222";
test("Fix checks review before starting and post in the original thread", async () => {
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
  // The review opens as a new message; the finding card stays as it is.
  assert.equal(editsCard(reviewCommand, true), false);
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
  const command = componentCommand(`lux:confirm-fix:${findingId}:${revision}`);
  assert.equal(editsCard(command, true), true);
  const started = await executeDiscordCommand(
    api,
    parseDiscordCommand(command),
    "confirm-1",
  );
  assert.equal(posts, 1);
  assert.equal(started.runId, runId);
  assert.equal(started.channelId, thread);
  const done = {
    ...report,
    run: { ...run, state: "completed", fixResult: { status: "fixed" } },
    worker: { state: "retired" },
  } as RunReport;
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
