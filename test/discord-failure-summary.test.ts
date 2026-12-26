import assert from "node:assert/strict";
import { test } from "node:test";
import { componentCommand, renderDiscord } from "../src/discord-components.ts";
import {
  executeDiscordCommand,
  parseDiscordCommand,
} from "../src/discord-commands.ts";
import type { RunReport } from "../src/discord-commands.ts";
import { agentSchema, projectSchema } from "../src/domain.ts";

// Protocol failures: a budget stop leaks a wire error or misidentifies a limit;
// unknown activity is called empty; findings or cleanup warnings disappear;
// terminal cards retain Refresh; reviewing retry starts paid work; empty history
// says "yet" after the run ends. Native Discord cannot be run in offline CI.
const agentId = "11111111-1111-4111-8111-111111111111";
const projectId = "22222222-2222-4222-8222-222222222222";
const runId = "33333333-3333-4333-8333-333333333333";
const createdAt = "2026-11-29T12:00:00Z";
const project = {
  ...projectSchema.parse({ origin: "https://docs.stripe.com" }),
  id: projectId,
  createdAt,
};
const agent = {
  ...agentSchema.parse({
    projectId,
    mode: "vanilla",
    name: "docs.stripe.com",
    task: "Check the docs",
    maxCostCents: 100,
  }),
  id: agentId,
  createdAt,
};
const report = (): RunReport => ({
  run: {
    id: runId,
    agentId,
    state: "failed",
    actions: 3,
    snapshot: { agent, project },
    createdAt,
    error: "Anthropic server_error: Anthropic stopped: budget_reached",
  } as RunReport["run"],
  events: [],
  findings: [],
  coverage: [],
  resources: [],
  worker: null,
});
function nodes(value: unknown): Record<string, unknown>[] {
  if (Array.isArray(value)) return value.flatMap(nodes);
  if (!value || typeof value !== "object") return [];
  const item = value as Record<string, unknown>;
  return [item, ...nodes(item.components)];
}
function payload(current: RunReport) {
  return JSON.parse(
    JSON.stringify(
      renderDiscord(
        { text: "", card: { kind: "run", run: current.run, report: current } },
        "https://lux.test",
        "failed-run",
      ),
    ),
  );
}

test("failed run status explains the provider budget and reviews retry without starting work", async () => {
  const requests: string[] = [];
  const api = {
    origin: "https://lux.test",
    async request<T>(path: string, method = "GET") {
      assert.equal(method, "GET", "Reviewing retry must not start a run");
      requests.push(path);
      if (path === `/runs/${runId}`) return report() as T;
      if (path === `/agents/${agentId}`) return agent as T;
      assert.equal(path, `/projects/${projectId}`);
      return project as T;
    },
  };
  const status = await executeDiscordCommand(
    api,
    parseDiscordCommand(`status ${runId}`),
    "status-click",
  );
  const output = JSON.parse(
    JSON.stringify(renderDiscord(status, api.origin, "status-click")),
  );
  const text = JSON.stringify(output);
  assert.match(text, /Anthropic stopped at its budget limit\./);
  assert.match(text, /No activity was recorded/);
  assert.match(text, /No findings were saved/);
  assert.doesNotMatch(
    text,
    /server_error|budget_reached|No recorded activity yet/,
  );
  const controls = nodes(output);
  assert.equal(
    controls.filter((item) => item.label === "View report").length,
    1,
  );
  assert(
    !controls.some(
      (item) => item.label === "Refresh" || item.label === "Start run",
    ),
  );
  const retry = controls.find((item) => item.label === "Review retry")!;
  assert(retry);
  const preview = await executeDiscordCommand(
    api,
    parseDiscordCommand(componentCommand(String(retry.custom_id))),
    "retry-click",
  );
  const review = JSON.stringify(
    renderDiscord(preview, api.origin, "retry-click"),
  );
  assert.match(review, /Projected cost limit/);
  assert.match(review, /Start run/);
  assert.match(review, /Advanced settings/);
  assert.deepEqual(requests, [
    `/runs/${runId}`,
    `/agents/${agentId}`,
    `/projects/${projectId}`,
  ]);
});

test("failure summaries preserve evidence, unknown activity and cleanup obligations", () => {
  const current = report();
  current.events = [
    {
      id: runId,
      runId,
      createdAt,
      message: "Opened documentation",
      details: {
        tool: "browser",
        phase: "explore",
        outcome: "recorded",
        evidenceIds: [],
      },
    },
  ];
  current.findings = [
    { id: runId, status: "confirmed" },
  ] as RunReport["findings"];
  current.resources = [{ state: "pending" }] as RunReport["resources"];
  const output = JSON.stringify(payload(current));
  assert.doesNotMatch(
    output,
    /No activity was recorded|No findings were saved/,
  );
  assert.match(output, /1 saved finding/);
  assert.match(output, /1 resources outstanding/);
  assert.match(output, /Open findings/);
  delete current.events;
  assert.doesNotMatch(
    JSON.stringify(payload(current)),
    /No activity was recorded/,
  );
  for (const [error, shown] of [
    ["No progress for 30 minutes", "No progress for 30 minutes"],
    [
      "Worker could not recover.",
      "Testing stopped early. The reason is in Lux.",
    ],
    [
      "OtherProvider stopped: budget_reached",
      "Testing stopped early. The reason is in Lux.",
    ],
    [
      "Anthropic server_error: unrelated error",
      "Testing stopped early. The reason is in Lux.",
    ],
  ] as const) {
    current.run.error = error;
    const text = nodes(payload(current))
      .flatMap((item) =>
        typeof item.content === "string"
          ? [item.content.replaceAll("\\_", "_")]
          : [],
      )
      .join("\n");
    assert(text.includes(shown));
    if (error !== shown) assert(!text.includes(error));
    assert(!text.includes("Anthropic stopped at its budget limit."));
  }
});

test("explicit empty history distinguishes active and terminal runs", () => {
  for (const state of ["running", "failed", "completed", "stopped"] as const) {
    const run = { ...report().run, state };
    const output = JSON.stringify(
      renderDiscord(
        {
          text: "",
          card: { kind: "activity", run, events: [], total: 0, page: 0 },
        },
        "https://lux.test",
        "history",
      ),
    );
    assert(
      output.includes(
        state === "running"
          ? "No recorded activity yet."
          : "No activity was recorded.",
      ),
      state,
    );
    if (state !== "running") assert(!output.includes("yet"));
  }
});
