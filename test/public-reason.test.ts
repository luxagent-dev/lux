// Failures this catches, listed before the code was written: a message with a
// reason that is not listed; a needed reason taken off the list; the agent's
// own words about the tested app lost; a completed run described as stopped.
import { messageLinks } from "../src/message-links.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { reportText } from "../src/discord-commands.ts";
import type { RunReport } from "../src/discord-commands.ts";
import { renderDiscord } from "../src/discord-components.ts";
import type { Run } from "../src/domain.ts";
import { previewComment, previewResult } from "../src/preview-report.ts";
import {
  publicReason,
  publicScheduleSummary,
  scheduleSummary,
} from "../src/public-reason.ts";
import { slackRunMessage } from "../src/slack-run-threads.ts";

const STOPPED_EARLY = "Testing stopped early. The reason is in Lux.";
const origin = "https://lux.test";
const links = await messageLinks(origin, "github");
const id = "33333333-3333-4333-8333-333333333333";
const HIDDEN = [
  { stopReason: "A reason added later" },
  { error: "Provider text added later" },
  { error: "Provider access was rejected. Check the key in Settings." },
];
const pull = {
  repository: "acme/shop",
  number: 42,
  title: "Add gift wrapping",
  url: "https://github.com/acme/shop/pull/42",
  sha: "0".repeat(40),
};

function messages(fields: Partial<Run>, mode: "first" | "vanilla") {
  const run = {
    id,
    agentId: id,
    actions: 3,
    createdAt: "2026-11-29T12:00:00Z",
    snapshot: { agent: { name: "Checkout", mode } },
    ...fields,
  } as Run;
  const report: RunReport = {
    run,
    findings: [],
    coverage: [],
    resources: [],
    worker: null,
  };
  const card = (value?: RunReport) =>
    JSON.stringify(
      renderDiscord(
        { text: "", card: { kind: "run", run, report: value } },
        origin,
        "reason",
      ),
    );
  return {
    github: previewComment({
      ruleId: id,
      run,
      pull,
      result: previewResult(run, [], [], new Set()),
      findings: [],
      earlier: [],
      checkId: id,
      links,
    }),
    slackBlocked: slackRunMessage({ stage: "blocked", run, origin }),
    slackFinal: slackRunMessage({
      stage: "final",
      run,
      origin,
      findings: [],
      cost: { totalEstimatedMicros: 0, meteringUnknown: true },
    }),
    discordCard: card(report),
    discordText: reportText(report, origin),
  };
}

test("messages outside Lux replace a reason that is not listed", () => {
  for (const fields of HIDDEN)
    for (const state of ["stopped", "blocked", "failed"] as const)
      for (const mode of ["first", "vanilla"] as const)
        for (const [place, text] of Object.entries(
          messages({ state, ...fields }, mode),
        )) {
          const name = `${place} ${state} ${mode} ${JSON.stringify(fields)}`;
          assert(text.includes(STOPPED_EARLY), name);
          for (const reason of Object.values(fields))
            assert(!text.includes(reason.slice(0, 20)), name);
        }
});

test("a fix check card replaces a reason that is not listed", () => {
  for (const fields of HIDDEN) {
    const { discordCard } = messages(
      { state: "stopped", nativeCheck: { findingId: id } as never, ...fields },
      "vanilla",
    );
    assert(discordCard.includes(STOPPED_EARLY));
    for (const reason of Object.values(fields))
      assert(!discordCard.includes(reason.slice(0, 20)));
  }
});

test("messages outside Lux keep listed reasons and the agent's blockers", () => {
  const blocker = "The preview asks for a login.";
  for (const [fields, shown] of [
    [{ stopReason: "Time limit reached" }, "Time limit reached"],
    [
      { stopReason: "Agent session failed", error: "Provider text" },
      "Agent session failed",
    ],
    [
      { stopReason: "Testing blocked", blockers: [blocker], error: blocker },
      blocker,
    ],
  ] as const)
    for (const [place, text] of Object.entries(
      messages({ state: "stopped", ...fields } as Partial<Run>, "first"),
    )) {
      assert(text.includes(shown), `${place}: ${shown}`);
      assert(!text.includes(STOPPED_EARLY), place);
      assert(!text.includes("Provider text"), place);
    }
});

test("needed reasons stay on the list", () => {
  for (const reason of [
    "Stopped by user",
    "A newer commit replaced this one",
    "Time limit reached",
    "No progress for 30 minutes",
    "Projected cost limit reached",
    "Budget reached",
    "Reported at the spending limit",
    "Agent session failed",
    "Hosted agent setup failed",
    "OpenAI could not start the hosted agent.",
    "Draft PR #12 created",
  ])
    assert.equal(
      publicReason({ state: "stopped", stopReason: reason }),
      reason,
    );
});

test("a completed run is never described as stopped", () => {
  const { slackFinal, discordCard, discordText } = messages(
    { state: "completed", stopReason: "A reason added later" },
    "first",
  );
  for (const text of [slackFinal, discordCard, discordText]) {
    assert(!text.includes(STOPPED_EARLY));
    assert(!text.includes("A reason added later"));
  }
});

test("schedule alerts replace a reason that is not listed", () => {
  const early = `Schedule completed: Nightly. ${STOPPED_EARLY}`;
  const hidden = "A reason added later";
  assert.equal(scheduleSummary("Nightly", hidden), early);
  for (const kept of [
    "Schedule end reached.",
    "Stopped after a bug was found.",
    undefined,
  ]) {
    const summary = scheduleSummary("Nightly", kept);
    assert.match(summary, new RegExp(kept ?? "No further runs are planned"));
    assert.equal(publicScheduleSummary("Nightly", summary), summary);
  }
  // Waiting to be sent.
  assert.equal(
    publicScheduleSummary("Nightly", `Schedule completed: Nightly. ${hidden}`),
    early,
  );
  assert.equal(publicScheduleSummary("Nightly", early), early);
});
