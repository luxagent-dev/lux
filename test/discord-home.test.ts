import { test } from "node:test";
import assert from "node:assert/strict";
import {
  executeDiscordCommand,
  parseDiscordCommand,
} from "../src/discord-commands.ts";
import {
  componentCommand,
  discordModal,
  modalCommand,
  renderDiscord,
} from "../src/discord-components.ts";
import {
  DEFAULT_MODEL,
  MODEL_IDS,
  MODELS,
  modelProvider,
} from "../src/models.ts";

type Call = { path: string; method?: string; body?: unknown };
// A fake Lux API that records every request, so each control can be traced to
// the same endpoint the text command and the public API already use.
function luxAPI(responses: Record<string, unknown>) {
  const calls: Call[] = [];
  return {
    calls,
    api: {
      origin: "https://lux.test",
      async request<T>(path: string, method?: string, body?: unknown) {
        calls.push({ path, method, body });
        const response = responses[`${method || "GET"} ${path}`];
        if (response instanceof Error) throw response;
        if (response === undefined)
          throw new Error(`Unexpected ${method || "GET"} ${path}`);
        return response as T;
      },
    },
  };
}
const run = (api: ReturnType<typeof luxAPI>["api"], text: string) =>
  executeDiscordCommand(api, parseDiscordCommand(text), "request-1");
type Component = {
  type: number;
  custom_id?: string;
  label?: string;
  url?: string;
  content?: string;
  style?: number;
  disabled?: boolean;
  options?: { value: string; label: string; default?: boolean }[];
  components?: Component[];
};
const flatten = (items: Component[]): Component[] =>
  items.flatMap((item) => [item, ...flatten(item.components || [])]);
const render = (result: Awaited<ReturnType<typeof run>>) =>
  flatten(
    renderDiscord(result, "https://lux.test", "receipt-1").components.map(
      (component) => component as unknown as Component,
    ),
  );

test("home shows status and every main and account action in Discord limits", async () => {
  const { api } = luxAPI({
    "GET /state": {
      projects: [],
      runs: [],
      agents: [{ id: "a" }, { id: "b" }],
    },
    "POST /findings/search": { items: [], total: 3 },
  });
  const parts = render(await run(api, "home"));
  const text = parts.map((part) => part.content || "").join("\n");
  assert.match(text, /2 agents · 3 fixes to review/);
  assert.doesNotMatch(text, /\/lux configure|\/lux launch/);
  const rows = parts.filter((part) => part.type === 1);
  assert(rows.every((row) => (row.components || []).length <= 5));
  const buttons = parts.filter((part) => part.type === 2);
  assert.deepEqual(
    buttons.map((button) => [button.label, button.custom_id || button.url]),
    [
      ["Run an agent", "lux:agents-latest"],
      ["New investigation", "lux:create"],
      ["Review fixes", "lux:feed"],
      ["Runs", "lux:runs:0"],
      ["Default model", "lux:account-model"],
      ["Billing keys", "lux:account-keys"],
      ["Limits", "lux:account-limits"],
      ["Lux settings", "https://lux.test"],
    ],
  );
  assert.equal(componentCommand("lux:feed"), "feed");
  assert.equal(componentCommand("lux:account-model"), "default-model");
  assert.equal(componentCommand("lux:account-keys"), "keys");
  assert.throws(() => componentCommand("lux:account-model:extra"));
});

test("home still opens when its status cannot load", async () => {
  const { api } = luxAPI({
    "GET /state": new Error("Lux is unavailable."),
    "POST /findings/search": new Error("Lux is unavailable."),
  });
  const parts = render(await run(api, "home"));
  assert(parts.some((part) => part.custom_id === "lux:agents-latest"));
  assert.doesNotMatch(
    parts.map((part) => part.content || "").join("\n"),
    /agents ·|unavailable/,
  );
});

// Risks: provider/model selections might save early, keep a model from another
// provider, lose the selected model, allow Save with no model, or break reset and
// old messages. Model choices must fit native Discord's 25-option menu limit.
// Saved -> provider change -> needs-model -> model choice -> selected draft;
// only Save or Reset writes launch defaults. Failed writes leave the draft intact.
test("default model drafts provider and model choices and saves only on confirmation", async () => {
  const { api, calls } = luxAPI({
    "GET /account/launch-defaults": { model: "claude-sonnet-5-5" },
    "PATCH /account/launch-defaults": { model: "gpt-6-luna" },
  });
  const initial = render(await run(api, "default-model"));
  const menus = initial.filter((part) => part.type === 3);
  assert.deepEqual(
    menus.map((part) => part.custom_id),
    ["lux:model-provider:claude-sonnet-5-5", "lux:model-choice:anthropic"],
  );
  assert.deepEqual(
    menus[0]!.options!.filter((o) => o.default).map((o) => o.label),
    ["Anthropic"],
  );
  assert.deepEqual(
    menus[1]!.options!.filter((o) => o.default).map((o) => o.value),
    ["claude-sonnet-5-5"],
  );
  const text = initial.map((part) => part.content || "").join("\n");
  assert.match(text, /For new agents\./);
  assert.match(text, /Provider/);
  assert.match(text, /Model/);
  assert(
    initial.some(
      (part) =>
        part.label === `Use ${MODELS[DEFAULT_MODEL].name} (Lux default)`,
    ),
  );
  const providerCommand = componentCommand(menus[0]!.custom_id!, ["openai"]);
  const providerDraft = render(await run(api, providerCommand));
  assert.equal(
    calls.length,
    1,
    "Draft choices must not contact the account API.",
  );
  const providerMenus = providerDraft.filter((part) => part.type === 3);
  assert.equal(providerMenus[0]!.custom_id, "lux:model-provider:none");
  assert.equal(providerMenus[1]!.custom_id, "lux:model-choice:openai");
  assert(providerMenus[1]!.options!.every((o) => !o.default));
  assert(
    providerDraft.some(
      (part) => part.label === "Save changes" && part.disabled,
    ),
  );
  assert.throws(() => componentCommand("lux:model-save:none"));
  const selected = componentCommand(providerMenus[1]!.custom_id, [
    "gpt-6-luna",
  ]);
  const ready = render(await run(api, selected));
  assert.equal(calls.length, 1);
  const save = ready.find((part) => part.label === "Save changes")!;
  assert.equal(save.disabled, false);
  const sameProvider = componentCommand("lux:model-provider:gpt-6-luna", [
    "openai",
  ]);
  assert.deepEqual(render(await run(api, sameProvider)), ready);
  const saved = await run(api, componentCommand(save.custom_id!));
  assert.deepEqual(calls.at(-1), {
    path: "/account/launch-defaults",
    method: "PATCH",
    body: { model: "gpt-6-luna" },
  });
  assert.match(saved.text, /GPT-6 Luna/);
  assert.equal(calls.length, 2);
  const failed = luxAPI({
    "PATCH /account/launch-defaults": new Error("Save failed"),
  });
  await assert.rejects(
    run(failed.api, componentCommand(save.custom_id!)),
    /Save failed/,
  );
  assert.equal(componentCommand(save.custom_id!), "default-model gpt-6-luna");
});

test("every model is reachable through its provider and invalid drafts are rejected", async () => {
  const { api, calls } = luxAPI({});
  for (const provider of ["openai", "anthropic", "google"] as const) {
    const parts = render(
      await run(api, componentCommand("lux:model-provider:none", [provider])),
    );
    const menu = parts.find(
      (part) => part.custom_id === `lux:model-choice:${provider}`,
    )!;
    assert(menu.options!.length <= 25);
    assert.deepEqual(
      menu.options!.map((o) => o.value),
      MODEL_IDS.filter((id) => modelProvider(id) === provider),
    );
    for (const option of menu.options!) {
      const choice = render(
        await run(api, componentCommand(menu.custom_id!, [option.value])),
      );
      const save = choice.find((part) => part.label === "Save changes")!;
      assert.equal(save.disabled, false);
      assert.equal(
        componentCommand(save.custom_id!),
        `default-model ${option.value}`,
      );
      assert(
        choice.some(
          (part) => part.custom_id === `lux:model-provider:${option.value}`,
        ),
      );
    }
  }
  assert.equal(calls.length, 0);
  for (const [id, values] of [
    ["lux:model-provider:none", ["mistral"]],
    ["lux:model-provider:bad-model", ["openai"]],
    ["lux:model-provider:none:extra", ["openai"]],
    ["lux:model-choice:openai", ["claude-sonnet-5-5"]],
    ["lux:model-choice:openai", ["gpt-6-luna", "gpt-6-sol"]],
    ["lux:model-save:gpt-6-luna:extra", []],
    ["lux:model-save:gpt-6-luna", ["gpt-6-sol"]],
  ] as const)
    assert.throws(() => componentCommand(id, [...values]));
  for (const value of [
    { state: "needs-model", provider: "mistral" },
    { state: "selected", model: "not-a-model" },
    { state: "selected", model: "gpt-6-luna", provider: "anthropic" },
  ])
    await assert.rejects(
      run(api, `default-model-draft ${JSON.stringify(value)}`),
    );
  assert.equal(calls.length, 0);
});

test("default model reset and existing provider menus retain the public command contract", async () => {
  assert.equal(
    componentCommand("lux:default-model:openai", ["gpt-6-luna"]),
    "default-model gpt-6-luna",
  );
  assert.throws(() =>
    componentCommand("lux:default-model:openai", ["claude-sonnet-5-5"]),
  );
  const { api, calls } = luxAPI({ "PATCH /account/launch-defaults": {} });
  const reset = await run(api, componentCommand("lux:default-model-reset"));
  assert.deepEqual(calls, [
    {
      path: "/account/launch-defaults",
      method: "PATCH",
      body: { model: null },
    },
  ]);
  const parts = render(reset);
  assert(
    parts.some(
      (part) => part.custom_id === `lux:model-provider:${DEFAULT_MODEL}`,
    ),
  );
});

test("billing keys show each provider's default and save a new default", async () => {
  const keys = [
    { provider: "openai", id: "work", name: "Work", isDefault: true },
    { provider: "openai", id: "side", name: "Side project", isDefault: false },
    { provider: "anthropic", id: "team", name: "Team", isDefault: false },
  ];
  const { api, calls } = luxAPI({
    "GET /account/provider-keys": { keys },
    "PUT /account/provider-key-default": {
      keys: keys.map((key) => ({ ...key, isDefault: key.id === "side" })),
    },
  });
  const parts = render(await run(api, "keys"));
  const menus = parts.filter((part) => part.type === 3);
  assert.deepEqual(
    menus.map((menu) => menu.custom_id),
    ["lux:default-key:openai", "lux:default-key:anthropic"],
  );
  assert.deepEqual(
    menus[0]!.options!.map((option) => [option.value, !!option.default]),
    [
      ["work", true],
      ["side", false],
    ],
  );
  const chosen = componentCommand("lux:default-key:openai", ["side"]);
  assert.equal(chosen, "default-key openai side");
  for (const [id, values] of [
    ["lux:default-key:openai", ["Bad Alias"]],
    ["lux:default-key:mistral", ["side"]],
    ["lux:default-key:openai", ["side", "work"]],
  ] as const)
    assert.throws(() => componentCommand(id, [...values]));
  await run(api, chosen);
  assert.deepEqual(calls.at(-1), {
    path: "/account/provider-key-default",
    method: "PUT",
    body: { provider: "openai", id: "side" },
  });
  const empty = luxAPI({ "GET /account/provider-keys": { keys: [] } });
  const none = render(await run(empty.api, "keys"));
  assert.equal(none.filter((part) => part.type === 3).length, 0);
  assert.match(
    none.map((part) => part.content || "").join("\n"),
    /No billing keys saved/,
  );
  assert(none.some((part) => part.url === "https://lux.test"));
});

// Risks: hidden monthly limits must survive concurrency edits; old open forms
// must still submit; invalid concurrency must not write account settings.
test("limits form edits concurrency and preserves the current monthly limit", async () => {
  const account = {
    limits: { concurrent_runs: 2, monthly_cents: 600 },
    allowance: { concurrent_runs: 4, monthly_cents: 1200 },
  };
  const modal = discordModal(
    "limits",
    undefined,
    undefined,
    account,
  ).toJSON() as unknown as Component & { title: string };
  assert.equal(modal.custom_id, "lux:form-concurrency");
  assert.equal(modal.components!.length, 1);
  const json = JSON.stringify(modal);
  assert.match(json, /"value":"2"/);
  assert.doesNotMatch(json, /minutes|on your account|description/);
  const fields: Record<string, string> = { concurrent: "1" };
  const get = (id: string) => {
    assert.equal(id, "concurrent");
    return fields[id]!;
  };
  const command = modalCommand("lux:form-concurrency", get);
  assert.equal(command, "limits 1");
  fields.concurrent = "two";
  assert.throws(() => modalCommand("lux:form-concurrency", get));
  fields.concurrent = "1";
  assert.throws(() => modalCommand("lux:form-concurrency:extra", get));
  const { api, calls } = luxAPI({
    "GET /account": {
      ...account,
      limits: { ...account.limits, monthly_cents: 300 },
    },
    "PUT /account": { concurrent_runs: 1, monthly_cents: 300 },
  });
  const saved = await run(api, command);
  assert.deepEqual(calls.at(-1), {
    path: "/account",
    method: "PUT",
    body: { concurrentRuns: 1, monthlyCents: 300 },
  });
  assert.match(saved.text, /Concurrent runs: 1/);
});

test("existing limits forms still save both explicit limits", async () => {
  const fields: Record<string, string> = { concurrent: "1", dollars: "300" };
  const command = modalCommand("lux:form-limits", (id) => fields[id]!);
  assert.equal(command, "limits 1 300");
  const { api, calls } = luxAPI({
    "PUT /account": { concurrent_runs: 1, monthly_cents: 30000 },
  });
  await run(api, command);
  assert.deepEqual(calls, [
    {
      path: "/account",
      method: "PUT",
      body: { concurrentRuns: 1, monthlyCents: 30000 },
    },
  ]);
});

test("home, help and account controls answer privately; other controls post in the channel", async () => {
  const { directDiscordCommand } =
    await import("../src/discord-interactions.ts");
  for (const command of [
    "home",
    "default-model",
    "default-model gpt-6-luna",
    'default-model-draft {"state":"needs-model","provider":"google"}',
    "keys",
    "default-key openai work",
    "limits",
    "limits 1 300",
    "limits 1",
    "help",
    'key "Dailyo" work',
    "preflight 11111111-1111-4111-8111-111111111111",
    "api GET /account",
    "config",
    "a command added later",
  ])
    assert(directDiscordCommand(command), command);
  for (const command of [
    "agents",
    "feed",
    "runs 0",
    "create",
    "test Dailyo",
    "run Dailyo",
  ])
    assert(!directDiscordCommand(command), command);
});
