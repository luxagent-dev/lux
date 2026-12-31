import { test } from "node:test";
import assert from "node:assert/strict";
import {
  agentFormCommand,
  createAgentModal,
  createAgentModalOptions,
} from "../src/discord-forms.ts";
import {
  executeDiscordCommand,
  parseDiscordCommand,
} from "../src/discord-commands.ts";
import { discordSlashDefinition } from "../src/discord-slash.ts";
import { MODEL_IDS, modelProvider } from "../src/models.ts";

// Failure cases this file guards:
// - the form exceeds Discord's limits (5 fields, 25 options) and Discord rejects it;
// - the preselected model or key is not the person's default, so an untouched form
//   silently runs a different model or bills a different account;
// - a chosen model or key is dropped on the way to the create-and-start request;
// - a key from another provider is accepted and the run fails later or bills wrongly;
// - an invalid URL or a failed request still writes something;
// - a slow or failing account lookup blocks the form from opening;
// - forms opened before this change (v3) stop working.

const keys = [
  { provider: "openai", id: "default", name: "Default", isDefault: true },
  { provider: "anthropic", id: "acme", name: "Acme", isDefault: true },
  { provider: "anthropic", id: "side", name: "Side project", isDefault: false },
];

type Label = {
  type: number;
  label: string;
  description?: string;
  component: {
    type: number;
    custom_id: string;
    required?: boolean;
    options?: { label: string; value: string; default?: boolean }[];
  };
};
const labels = (modal: ReturnType<typeof createAgentModal>) =>
  (modal.toJSON().components as unknown as Label[]).map((field) => ({
    ...field,
    component: {
      ...field.component,
      options: field.component.options?.map(({ label, value, default: d }) => ({
        label,
        value,
        default: d,
      })),
    },
  }));

function api(fail?: Error) {
  const writes: { path: string; method: string; body: unknown }[] = [];
  return {
    writes,
    origin: "https://lux.test",
    async request<T>(path: string, method = "GET", body?: unknown): Promise<T> {
      if (fail) throw fail;
      if (method !== "GET") writes.push({ path, method, body });
      if (path === "/account/launch-defaults")
        return { model: "claude-sonnet-5-5" } as T;
      if (path === "/account/provider-keys") return { keys } as T;
      if (path === "/setup")
        return {
          project: { id: "p" },
          agent: { id: "a" },
          run: {
            id: "33333333-3333-4333-8333-333333333333",
            agentId: "a",
            state: "queued",
            createdAt: "2026-11-30T00:00:00.000Z",
          },
        } as T;
      throw new Error(`Unexpected request ${method} ${path}`);
    },
  };
}
const execute = (client: ReturnType<typeof api>, command: string) =>
  executeDiscordCommand(
    client,
    parseDiscordCommand(command),
    "test-command-123456789",
  );
const submit = (
  client: ReturnType<typeof api>,
  fields: Record<string, string>,
  model: string,
  key: string,
) =>
  execute(
    client,
    agentFormCommand(
      "lux:form-create-v4",
      (id) => fields[id] ?? "",
      (id) => (id === "model" ? [model] : id === "key" ? [key] : []),
    ),
  );

test("The create form preselects the account defaults within Discord limits", async () => {
  const options = await createAgentModalOptions(api());
  assert.deepEqual(options?.defaultModel, "claude-sonnet-5-5");
  const modal = createAgentModal(options);
  assert.equal(modal.toJSON().custom_id, "lux:form-create-v4");
  const fields = labels(modal);
  assert(fields.length <= 5);
  assert.deepEqual(
    fields.map((f) => f.component.custom_id),
    ["url", "instructions", "model", "key"],
  );
  assert.equal(fields[0]!.label, "GitHub repository or app address");
  assert.equal(fields[0]!.component.required, true);
  assert.equal(fields[1]!.label, "What to test in an app");
  assert.equal(fields[1]!.component.required, false);
  assert.equal(
    fields[1]!.description,
    "Optional. Leave blank for a repository. Lux decides what to look for.",
  );
  const models = fields[2]!.component.options!;
  assert(models.length <= 25);
  assert.equal(new Set(models.map((o) => o.value)).size, models.length);
  assert.deepEqual(
    models.filter((o) => o.default),
    [
      {
        label: "Claude Sonnet 5.5 (your default)",
        value: "claude-sonnet-5-5",
        default: true,
      },
    ],
  );
  for (const provider of ["openai", "anthropic", "google"])
    assert(
      models.some((o) => modelProvider(o.value) === provider),
      `${provider} models are offered`,
    );
  const choices = fields[3]!.component.options!;
  assert.deepEqual(choices[0], {
    label: "Your default key",
    value: "default",
    default: true,
  });
  assert.deepEqual(
    choices.slice(1).map((o) => [o.label, o.value]),
    [
      ["Default (OpenAI)", "openai:default"],
      ["Acme (Anthropic)", "anthropic:acme"],
      ["Side project (Anthropic)", "anthropic:side"],
    ],
  );
  const many = createAgentModal({
    defaultModel: MODEL_IDS.at(-1),
    keys: Array.from({ length: 40 }, (_, i) => ({
      provider: "openai",
      id: `key-${i}`,
      name: `Key ${i}`,
      isDefault: false,
    })),
  });
  for (const field of labels(many).slice(2)) {
    assert(field.component.options!.length <= 25);
    assert.equal(field.component.options!.filter((o) => o.default).length, 1);
  }
  assert.equal(
    labels(many)[2]!.component.options!.find((o) => o.default)!.value,
    MODEL_IDS.at(-1),
    "An older default model is still offered and preselected.",
  );
});

test("The form still opens when the account lookup fails or is slow", async () => {
  assert.equal(
    await createAgentModalOptions(api(new Error("Lux is unavailable."))),
    undefined,
  );
  const slow = {
    request: () => new Promise<never>(() => {}),
  };
  const started = Date.now();
  assert.equal(await createAgentModalOptions(slow, 50), undefined);
  assert(Date.now() - started < 1000);
  const fields = labels(createAgentModal());
  assert.deepEqual(fields[2]!.component.options![0], {
    label: "Your default model",
    value: "default",
    default: true,
  });
  assert.deepEqual(fields[3]!.component.options, [
    { label: "Your default key", value: "default", default: true },
  ]);
});

test("Submitting creates the agent and starts its run with the chosen model and key", async () => {
  const untouched = api();
  const result = await submit(
    untouched,
    { url: "https://shop.test/cart", instructions: "  " },
    "default",
    "default",
  );
  assert.deepEqual(untouched.writes, [
    {
      path: "/setup",
      method: "POST",
      body: {
        project: { origin: "https://shop.test" },
        agent: (untouched.writes[0]!.body as { agent: unknown }).agent,
        start: true,
        reuseProject: true,
      },
    },
  ]);
  const agent = (
    untouched.writes[0]!.body as { agent: Record<string, unknown> }
  ).agent;
  assert.equal(agent.name, "shop.test");
  assert.equal(
    agent.model,
    undefined,
    "Untouched form uses the account default",
  );
  assert.equal(agent.providerKeyId, undefined);
  assert.equal(result.runId, "33333333-3333-4333-8333-333333333333");
  assert.equal(result.card?.kind, "run");

  const chosen = api();
  await submit(
    chosen,
    { url: "https://shop.test", instructions: "Check the cart total." },
    "claude-opus-5-5",
    "anthropic:side",
  );
  const body = chosen.writes[0]!.body as {
    agent: Record<string, unknown>;
    start: boolean;
  };
  assert.equal(body.agent.model, "claude-opus-5-5");
  assert.equal(body.agent.providerKeyId, "side");
  assert.equal(body.agent.task, "Check the cart total.");
  assert.equal(body.start, true);
});

test("Mismatched keys, bad URLs, unknown values and failed requests write nothing", async () => {
  const client = api();
  await assert.rejects(
    submit(
      client,
      { url: "https://shop.test", instructions: "" },
      "gpt-6-luna",
      "anthropic:acme",
    ),
    /Choose a billing key for OpenAI/,
  );
  for (const url of [
    "https://a:b@shop.test",
    "file:///tmp/test",
    "https://shop.test?secret=x",
    "",
  ])
    await assert.rejects(
      submit(client, { url, instructions: "" }, "default", "default"),
    );
  for (const [model, key] of [
    ["not-a-model", "default"],
    ["default", "nope"],
    ["default", "openai:"],
  ])
    await assert.rejects(
      submit(
        client,
        { url: "https://shop.test", instructions: "" },
        model!,
        key!,
      ),
    );
  assert.deepEqual(client.writes, []);
  const unlinked = api(new Error("Connect your Lux account first."));
  await assert.rejects(
    submit(
      unlinked,
      { url: "https://shop.test", instructions: "" },
      "default",
      "default",
    ),
    /Connect your Lux account/,
  );
});

test("Forms opened before this change still save without starting a run", async () => {
  const command = agentFormCommand(
    "lux:form-create-v3",
    (id) => (id === "url" ? "https://shop.test" : ""),
    () => {
      throw new Error("The older form has no select fields");
    },
  );
  assert.match(command, /^create-form /);
  assert.equal(
    JSON.parse(command.slice("create-form ".length)).start,
    undefined,
  );
});

test("/lux create opens the form", () => {
  const create = discordSlashDefinition()
    .toJSON()
    .options!.find((option) => option.name === "create") as {
    description: string;
    options?: unknown[];
  };
  assert.equal(create.description, "Start an investigation with a form");
  assert.equal(create.options?.length ?? 0, 0);
});
