import { test } from "node:test";
import assert from "node:assert/strict";
import { ApplicationCommandOptionType } from "discord.js";
import {
  discordSlashCommand,
  discordSlashCommands,
  discordSlashDefinition,
  discordModelChoices,
} from "../src/discord-slash.ts";
import {
  discordHelp,
  executeDiscordCommand,
  parseDiscordCommand,
} from "../src/discord-commands.ts";
import { renderDiscord } from "../src/discord-components.ts";

function options(name: string, values: Record<string, string | number> = {}) {
  return {
    getSubcommand: () => name,
    getString: (key: string) =>
      typeof values[key] === "string" ? values[key] : null,
    getInteger: (key: string) =>
      typeof values[key] === "number" ? values[key] : null,
  } as Parameters<typeof discordSlashCommand>[0];
}

test("typing /lux lists the main tasks and retains old command handling", () => {
  const definition = discordSlashDefinition().toJSON();
  assert.equal(definition.name, "lux");
  assert.deepEqual(
    definition.options?.map((option) => option.name),
    ["home", "run", "create", "runs", "command"],
  );
  assert.equal(
    definition.options?.[0]?.description,
    "Open Lux: run, create, results and account settings",
  );
  assert.equal(discordSlashCommands.length, 34);
  assert(
    definition.options?.every(
      (option) => option.type === ApplicationCommandOptionType.Subcommand,
    ),
  );
  assert.equal(discordSlashCommand(options("home")), "home");
  assert.equal(discordSlashCommand(options("help")), "help");
  assert.equal(discordSlashCommand(options("run")), "agents");
  // Commands removed from the slash list still work as @Lux text commands.
  for (const text of [
    "keys",
    "default-key openai work",
    "default-model reset",
    "launch https://example.com",
    "limits 1 30",
  ])
    assert.equal(parseDiscordCommand(text).name, text.split(" ")[0]);
  assert.match(discordHelp, /\/lux home/);
  for (const hidden of ["launch", "keys", "default-key", "model"])
    assert.doesNotMatch(discordHelp, new RegExp(`/lux ${hidden}\\b`));
  assert.match(discordHelp, /\/lux command/);
  assert.match(discordHelp, /launch <URL>/);
  assert(discordHelp.length < 1900);
});

test("native slash arguments use the existing command validation path", async () => {
  const id = "11111111-1111-4111-8111-111111111111";
  assert.equal(
    discordSlashCommand(options("status", { run: id })),
    `status ${id}`,
  );
  assert.equal(
    discordSlashCommand(
      options("configure", { agent: id, json: '{"name":"A B"}' }),
    ),
    `configure ${id} {"name":"A B"}`,
  );
  assert.equal(
    discordSlashCommand(options("limits", { concurrent: 2, minutes: 30 })),
    "limits 2 30",
  );
  assert.equal(discordSlashCommand(options("limits")), "limits");
  assert.throws(() =>
    discordSlashCommand(options("limits", { concurrent: 2 })),
  );
  assert.equal(
    discordSlashCommand(options("command", { text: "find a bug in my app" })),
    "find a bug in my app",
  );
  assert.equal(discordSlashCommand(options("", { command: "help" })), "help");
  const api = {
    origin: "https://lux.test",
    async request(): Promise<never> {
      throw new Error("Help must not call Lux or a model.");
    },
  };
  const help = renderDiscord(
    await executeDiscordCommand(
      api,
      parseDiscordCommand(discordSlashCommand(options("help"))),
      "click-1",
    ),
    api.origin,
    "click-1",
  );
  assert.match(JSON.stringify(help.components), /Run an agent/);
  assert.match(JSON.stringify(help.components), /lux:account-model/);
  assert.match(JSON.stringify(help.components), /\/lux run/);
  assert.doesNotMatch(JSON.stringify(help.components), /\/lux configure/);
});

test("model autocomplete covers the catalog within Discord limits", () => {
  assert.equal(discordModelChoices("").length, 25);
  assert(
    discordModelChoices("gemini-2.5-flash-lite").some(
      (item) => item.value === "gemini-2.5-flash-lite",
    ),
  );
  assert(
    discordModelChoices("Claude Sonnet").some(
      (item) => item.value === "claude-sonnet-5-5",
    ),
  );
  assert.equal(discordModelChoices("not-a-model").length, 0);
  assert.deepEqual(discordModelChoices("reset", true), [
    { name: "Use Lux default", value: "reset" },
  ]);
  assert.equal(
    discordSlashCommand(
      options("launch", { target: "https://example.com", model: "gpt-6-luna" }),
    ),
    'launch https://example.com {"model":"gpt-6-luna"}',
  );
  assert.throws(
    () =>
      discordSlashCommand(
        options("launch", {
          target: "https://example.com",
          model: "gpt-6-luna",
          settings: '{"model":"gpt-6.2-sol"}',
        }),
      ),
    /model/,
  );
});
