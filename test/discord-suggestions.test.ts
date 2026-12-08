// Ways /lux suggestions could fail, written before the code:
// 1. A slash option that names an agent or key has no suggestions at all.
// 2. Suggestions read another account: a bot, a direct message, or a thread
//    reaches data that is not linked to that person and channel.
// 3. One keystroke triggers many reads (per-agent lookups) or an unbounded list.
// 4. Discord rejects the response: more than 25 choices, or names over 100.
// 5. The chosen value is not accepted by the command handler.
// 6. An API failure or slow response throws to Discord instead of returning [].
// 7. Key suggestions ignore the provider already chosen for default-key.
import { test } from "node:test";
import assert from "node:assert/strict";
import { ApplicationCommandOptionType } from "discord.js";
import {
  autocompleteChoices,
  discordSuggestions,
  suggestionKind,
} from "../src/discord-suggestions.ts";
import {
  discordSlashCommand,
  discordSlashDefinition,
} from "../src/discord-slash.ts";
import { discordChatInput } from "../src/discord-interactions.ts";
import type { DiscordInteraction } from "../src/discord-interactions.ts";
import { discordSlashCommands } from "../src/chat-command-catalog.ts";

const uuid = (n: number) =>
  `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
function agent(n: number, name: string, extra: Record<string, unknown> = {}) {
  return {
    id: uuid(n),
    name,
    projectId: uuid(900),
    createdAt: new Date(Date.UTC(2026, 0, 1, 0, n)).toISOString(),
    projectOrigin: "https://shop.acme-demo.com",
    ...extra,
  };
}
function fakeAPI(reply: (path: string, method: string, body?: any) => unknown) {
  const calls: { path: string; method: string; body?: any }[] = [];
  return {
    calls,
    api: {
      async request<T>(path: string, method = "GET", body?: unknown) {
        calls.push({ path, method, body });
        return reply(path, method, body) as T;
      },
    },
  };
}

test("every agent and billing key option asks Discord for suggestions", () => {
  const definition = discordSlashDefinition().toJSON();
  const autocomplete = (command: string, option: string) => {
    const subcommand = definition.options?.find(
      (item) => item.name === command,
    ) as
      | { options?: { name: string; autocomplete?: boolean; type: number }[] }
      | undefined;
    return subcommand?.options?.find((item) => item.name === option);
  };
  for (const [command, option] of [
    ["run", "agent"],
    ["run", "key"],
    ["key", "agent"],
    ["key", "key"],
    ["model", "agent"],
    ["default-key", "key"],
    ["launch", "key"],
  ] as const) {
    // Registered commands carry the flag to Discord. Hidden ones keep it in the
    // catalog, so the suggestions return if the command is shown again.
    const entry = discordSlashCommands.find((item) => item.name === command)!;
    if (entry.hidden)
      assert.equal(
        entry.fields?.find((item) => item.name === option)?.autocomplete,
        true,
        `${command} ${option}`,
      );
    else {
      const field = autocomplete(command, option);
      assert.equal(field?.type, ApplicationCommandOptionType.String);
      assert.equal(field?.autocomplete, true, `${command} ${option}`);
    }
    assert.ok(suggestionKind(command, option), `${command} ${option}`);
  }
  assert.equal(suggestionKind("launch", "target"), null);
  assert.equal(suggestionKind("default-key", "provider"), null);
  assert.equal(suggestionKind("model", "model"), null);
});

test("agent suggestions use one bounded search and show site and last result", async () => {
  const items = [
    agent(1, "Checkout flow", {
      latestRun: { state: "completed", createdAt: "2026-02-03T00:00:00Z" },
    }),
    agent(2, "Checkout with saved cards", {
      latestRun: { state: "failed", createdAt: "2026-02-05T00:00:00Z" },
    }),
    agent(3, "Guest checkout and promo codes"),
  ];
  const { api, calls } = fakeAPI(() => ({ items }));
  const choices = await discordSuggestions(api, {
    subcommand: "run",
    option: "agent",
    query: " chec ",
  });
  assert.deepEqual(calls, [
    {
      path: "/history/search",
      method: "POST",
      body: { kind: "agent", pageSize: 25, search: "chec" },
    },
  ]);
  assert.deepEqual(choices, [
    {
      name: "Checkout with saved cards · shop.acme-demo.com · Failed",
      value: uuid(2),
    },
    {
      name: "Checkout flow · shop.acme-demo.com · Completed",
      value: uuid(1),
    },
    {
      name: "Guest checkout and promo codes · shop.acme-demo.com · Never run",
      value: uuid(3),
    },
  ]);
  // The chosen value is an agent ID, which every agent command accepts.
  assert.equal(
    discordSlashCommand({
      getSubcommand: () => "run",
      getString: (key: string) => (key === "agent" ? uuid(2) : null),
      getInteger: () => null,
    } as never),
    `run "${uuid(2)}"`,
  );
});

test("a site typed instead of a name filters the recent agents by host", async () => {
  const { api, calls } = fakeAPI(() => ({
    items: [
      agent(1, "Checkout flow"),
      agent(2, "Docs search", { projectOrigin: "https://docs.example.com" }),
    ],
  }));
  const choices = await discordSuggestions(api, {
    subcommand: "model",
    option: "agent",
    query: "docs.example",
  });
  assert.deepEqual(calls[0]!.body, { kind: "agent", pageSize: 25 });
  assert.deepEqual(
    choices.map((choice) => choice.value),
    [uuid(2)],
  );
});

test("suggestions stay within Discord limits", async () => {
  const long = "Account settings and saved addresses ".repeat(5);
  const { api } = fakeAPI(() => ({
    items: Array.from({ length: 40 }, (_, n) => agent(n + 1, `${long}${n}`)),
  }));
  const choices = await discordSuggestions(api, {
    subcommand: "run",
    option: "agent",
    query: "",
  });
  assert.equal(choices.length, 25);
  for (const choice of choices) {
    assert.ok(choice.name.length >= 1 && choice.name.length <= 100);
    assert.ok(choice.value.length <= 100);
    assert.match(choice.name, /… · shop\.acme-demo\.com · Never run$/);
  }
});

test("an empty account gets no suggestions", async () => {
  const { api } = fakeAPI((path) =>
    path === "/history/search" ? { items: [] } : { keys: [] },
  );
  assert.deepEqual(
    await discordSuggestions(api, {
      subcommand: "run",
      option: "agent",
      query: "",
    }),
    [],
  );
  assert.deepEqual(
    await discordSuggestions(api, {
      subcommand: "run",
      option: "key",
      query: "",
    }),
    [],
  );
});

test("key suggestions show the alias and provider and honor the chosen provider", async () => {
  const keys = [
    { provider: "openai", id: "default", name: "Personal", isDefault: true },
    { provider: "openai", id: "acme", name: "Acme billing", isDefault: false },
    { provider: "anthropic", id: "acme", name: "Acme", isDefault: true },
  ];
  const { api, calls } = fakeAPI(() => ({ keys }));
  assert.deepEqual(
    await discordSuggestions(api, {
      subcommand: "run",
      option: "key",
      query: "acme",
    }),
    [
      { name: "acme · OpenAI · Acme billing", value: "acme" },
      { name: "acme · Anthropic · Acme · default", value: "acme" },
    ],
  );
  assert.deepEqual(calls[0], {
    path: "/account/provider-keys",
    method: "GET",
    body: undefined,
  });
  assert.deepEqual(
    await discordSuggestions(api, {
      subcommand: "default-key",
      option: "key",
      query: "",
      provider: "anthropic",
    }),
    [{ name: "acme · Anthropic · Acme · default", value: "acme" }],
  );
  const agentKeys = await discordSuggestions(api, {
    subcommand: "key",
    option: "key",
    query: "",
  });
  assert.deepEqual(agentKeys[0], {
    name: "reset · Use the provider default",
    value: "reset",
  });
  assert.equal(agentKeys.length, 4);
  assert.equal(
    (
      await discordSuggestions(api, {
        subcommand: "run",
        option: "key",
        query: "",
      })
    ).some((choice) => choice.value === "reset"),
    false,
  );
});

test("failures and slow reads answer Discord with no suggestions", async () => {
  const logged: unknown[] = [];
  assert.deepEqual(
    await autocompleteChoices(
      async () => {
        throw new Error("Lux is unavailable.");
      },
      (error) => logged.push(error),
    ),
    [],
  );
  assert.equal(logged.length, 1);
  const started = Date.now();
  assert.deepEqual(
    await autocompleteChoices(
      () => new Promise(() => {}),
      (error) => logged.push(error),
      50,
    ),
    [],
  );
  assert.ok(Date.now() - started < 1000);
  assert.equal(logged.length, 2);
});

test("every request reads the account linked to its person and channel", () => {
  const base: DiscordInteraction = {
    id: "999999999999999999",
    application_id: "888888888888888888",
    type: 4,
    token: "token",
    guild_id: "111111111111111111",
    channel_id: "222222222222222222",
    member: { user: { id: "333333333333333333" } },
  };
  assert.deepEqual(discordChatInput(base), {
    kind: "discord",
    userId: "333333333333333333",
    workspaceId: "111111111111111111",
    channelId: "222222222222222222",
    messageId: "999999999999999999",
  });
  // A thread uses the connection of the channel it belongs to.
  assert.equal(
    discordChatInput({
      ...base,
      channel_id: "444444444444444444",
      channel: {
        id: "444444444444444444",
        type: 11,
        parent_id: "222222222222222222",
      },
    }).channelId,
    "222222222222222222",
  );
  assert.throws(
    () =>
      discordChatInput({
        ...base,
        guild_id: undefined,
        member: undefined,
        user: { id: "333333333333333333" },
      }),
    /server channel/,
  );
  assert.throws(
    () =>
      discordChatInput({
        ...base,
        member: { user: { id: "333333333333333333", bot: true } },
      }),
    /server channel/,
  );
});
