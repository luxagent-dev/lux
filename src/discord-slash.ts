import { SlashCommandBuilder } from "discord.js";
import type { ChatInputCommandInteraction } from "discord.js";
import { acceptedModel } from "./model-command.ts";
import { MODEL_IDS, MODELS } from "./models.ts";
import { ensure } from "./domain.ts";

import { discordSlashCommands } from "./chat-command-catalog.ts";
export { discordSlashCommands } from "./chat-command-catalog.ts";

export function discordSlashDefinition() {
  const definition = new SlashCommandBuilder()
    .setName("lux")
    .setDescription("Create and control Lux testing agents");
  for (const command of discordSlashCommands.filter((item) => !item.hidden))
    definition.addSubcommand((subcommand) => {
      subcommand.setName(command.name).setDescription(command.description);
      for (const field of command.fields || []) {
        if (field.kind === "integer")
          subcommand.addIntegerOption((option) => {
            option
              .setName(field.name)
              .setDescription(field.description)
              .setRequired(!!field.required);
            if (field.min !== undefined) option.setMinValue(field.min);
            if (field.max !== undefined) option.setMaxValue(field.max);
            return option;
          });
        else
          subcommand.addStringOption((option) => {
            option
              .setName(field.name)
              .setDescription(field.description)
              .setRequired(!!field.required);
            if (field.autocomplete) option.setAutocomplete(true);
            if (field.maxLength !== undefined)
              option.setMaxLength(field.maxLength);
            return option;
          });
      }
      return subcommand;
    });
  return definition;
}

export function discordSlashCommand(
  options: Pick<
    ChatInputCommandInteraction["options"],
    "getSubcommand" | "getString" | "getInteger"
  >,
) {
  const name = options.getSubcommand(false);
  if (!name) return options.getString("command", true);
  const command = discordSlashCommands.find((item) => item.name === name);
  ensure(command, "Unknown Lux command.");
  if (name === "run") {
    const agent = options.getString("agent"),
      key = options.getString("key");
    ensure(agent || !key, "Choose an agent when selecting a billing key.");
    return agent
      ? `run ${JSON.stringify(agent)}${key ? ` --key ${JSON.stringify(key)}` : ""}`
      : "agents";
  }
  if (name === "key")
    return `key ${JSON.stringify(options.getString("agent", true))} ${JSON.stringify(options.getString("key", true))}`;
  if (name === "command") return options.getString("text", true);
  if (name === "model") {
    const agent = options.getString("agent", true);
    const model = options.getString("model");
    return `model ${JSON.stringify(agent)}${model ? ` ${acceptedModel(model)}` : ""}`;
  }
  if (name === "default-model") {
    const model = options.getString("model");
    return `default-model${model ? ` ${model === "reset" ? "reset" : acceptedModel(model)}` : ""}`;
  }
  if (name === "launch") {
    const target = options.getString("target", true);
    const model = options.getString("model");
    const text = options.getString("settings");
    const key = options.getString("key");
    if (!model && !key) return `launch ${target}${text ? ` ${text}` : ""}`;
    const settings = text ? JSON.parse(text) : {};
    ensure(
      settings && typeof settings === "object" && !Array.isArray(settings),
      "Supply settings as a JSON object.",
    );
    ensure(!model || settings.model === undefined, "Choose the model once.");
    ensure(
      !key || settings.providerKeyId === undefined,
      "Choose the billing key once.",
    );
    return `launch ${target} ${JSON.stringify({ ...settings, ...(model ? { model: acceptedModel(model) } : {}), ...(key ? { providerKeyId: key } : {}) })}`;
  }
  const values = (command.fields || []).map((field) => {
    const value =
      field.kind === "integer"
        ? options.getInteger(field.name, !!field.required)
        : options.getString(field.name, !!field.required);
    ensure(value !== null || !field.required, `Supply ${field.name}.`);
    return value;
  });
  ensure(
    name !== "limits" || (values[0] === null) === (values[1] === null),
    "Give both limits or leave both blank.",
  );
  return [name, ...values.filter((value) => value !== null)].join(" ");
}

export function discordModelChoices(query: string, includeReset = false) {
  const search = query.trim().toLowerCase();
  return [
    ...(includeReset ? [{ name: "Use Lux default", value: "reset" }] : []),
    ...MODEL_IDS.map((id) => ({ name: MODELS[id].name, value: id })),
  ]
    .filter((item) =>
      `${item.name} ${item.value}`.toLowerCase().includes(search),
    )
    .slice(0, 25);
}
