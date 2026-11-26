import { test } from "node:test";
import assert from "node:assert/strict";
import { ApplicationCommandOptionType } from "discord.js";
import {
  discordSlashCommand,
  discordSlashCommands,
  discordSlashDefinition,
} from "../src/discord-slash.ts";
import { immediateDiscordResponse } from "../src/discord-bot.ts";

function options(name: string, values: Record<string, string | number> = {}) {
  return {
    getSubcommand: () => name,
    getString: (key: string) =>
      typeof values[key] === "string" ? (values[key] as string) : null,
    getInteger: (key: string) =>
      typeof values[key] === "number" ? (values[key] as number) : null,
  } as Parameters<typeof discordSlashCommand>[0];
}

test("typing /lux lists the main tasks and retains old command handling", () => {
  const definition = discordSlashDefinition().toJSON();
  assert.equal(definition.name, "lux");
  assert.deepEqual(
    definition.options?.map((option) => option.name),
    ["help", "run", "agents", "runs", "create", "launch", "command"],
  );
  assert.equal(discordSlashCommands.length, 27);
  assert(
    definition.options?.every(
      (option) => option.type === ApplicationCommandOptionType.Subcommand,
    ),
  );
  assert.equal(discordSlashCommand(options("help")), "help");
  assert.equal(discordSlashCommand(options("run")), "agents");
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
  const help = await immediateDiscordResponse(
    discordSlashCommand(options("help")),
    api,
    "click-1",
  );
  assert(help);
  assert.match(JSON.stringify(help.components), /Run an agent/);
  assert.match(JSON.stringify(help.components), /\/lux run/);
  assert.doesNotMatch(JSON.stringify(help.components), /\/lux configure/);
});
