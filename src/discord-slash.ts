import { SlashCommandBuilder } from "discord.js";
import type { ChatInputCommandInteraction } from "discord.js";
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
  if (name === "run") return "agents";
  if (name === "command") return options.getString("text", true);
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
