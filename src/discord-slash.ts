import { SlashCommandBuilder } from "discord.js";
import type { ChatInputCommandInteraction } from "discord.js";
import { ensure } from "./domain.ts";

type Field = {
  name: string;
  description: string;
  kind: "string" | "integer";
  required?: boolean;
  maxLength?: number;
  min?: number;
  max?: number;
};
type Command = {
  name: string;
  description: string;
  fields?: readonly Field[];
  hidden?: true;
};

const agent: Field = {
  name: "agent",
  description: "Saved agent ID",
  kind: "string",
  required: true,
  maxLength: 36,
};
const run: Field = {
  name: "run",
  description: "Run ID",
  kind: "string",
  required: true,
  maxLength: 36,
};
const page: Field = {
  name: "page",
  description: "Page number, starting at zero",
  kind: "integer",
  min: 0,
  max: 100000,
};

export const discordSlashCommands: readonly Command[] = [
  { name: "help", description: "Show what Lux can do" },
  { name: "run", description: "Choose an agent and review a run" },
  {
    name: "projects",
    description: "List projects",
    fields: [page],
    hidden: true,
  },
  { name: "agents", description: "List saved agents", fields: [page] },
  { name: "runs", description: "List runs", fields: [page] },
  { name: "create", description: "Open the agent creation form" },
  {
    name: "configure",
    description: "Change agent settings with JSON",
    fields: [
      agent,
      {
        name: "json",
        description: "Settings as JSON",
        kind: "string",
        required: true,
        maxLength: 6000,
      },
    ],
    hidden: true,
  },
  {
    name: "preflight",
    description: "Check agent readiness",
    fields: [agent],
    hidden: true,
  },
  {
    name: "start",
    description: "Preview an agent run",
    fields: [agent],
    hidden: true,
  },
  {
    name: "status",
    description: "Show run progress",
    fields: [run],
    hidden: true,
  },
  {
    name: "results",
    description: "Show run findings",
    fields: [run],
    hidden: true,
  },
  { name: "pause", description: "Pause a run", fields: [run], hidden: true },
  { name: "resume", description: "Resume a run", fields: [run], hidden: true },
  { name: "stop", description: "Stop a run", fields: [run], hidden: true },
  {
    name: "close",
    description: "Close a blocked run",
    fields: [run],
    hidden: true,
  },
  {
    name: "message",
    description: "Send an instruction to a run",
    fields: [
      run,
      {
        name: "instruction",
        description: "Instruction for the run",
        kind: "string",
        required: true,
        maxLength: 4000,
      },
    ],
    hidden: true,
  },
  {
    name: "verify-fix",
    description: "Check a saved finding again",
    fields: [
      {
        name: "finding",
        description: "Finding ID",
        kind: "string",
        required: true,
        maxLength: 36,
      },
    ],
    hidden: true,
  },
  {
    name: "limits",
    description: "Show or lower account limits",
    fields: [
      {
        name: "concurrent",
        description: "Maximum concurrent runs",
        kind: "integer",
        min: 1,
        max: 20,
      },
      {
        name: "minutes",
        description: "Maximum monthly minutes",
        kind: "integer",
        min: 1,
        max: 1000000,
      },
    ],
    hidden: true,
  },
  {
    name: "delete-agent",
    description: "Delete an idle agent",
    fields: [agent],
    hidden: true,
  },
  {
    name: "delete-project",
    description: "Delete an idle project",
    fields: [
      {
        name: "project",
        description: "Project ID",
        kind: "string",
        required: true,
        maxLength: 36,
      },
    ],
    hidden: true,
  },
  { name: "config", description: "Show bot connection details", hidden: true },
  {
    name: "agent",
    description: "Show an agent",
    fields: [agent],
    hidden: true,
  },
  {
    name: "settings",
    description: "Open agent settings",
    fields: [agent],
    hidden: true,
  },
  {
    name: "rules",
    description: "Show agent scope rules",
    fields: [agent, page],
    hidden: true,
  },
  {
    name: "tool-list",
    description: "Show agent tools",
    fields: [agent, page],
    hidden: true,
  },
  {
    name: "command",
    description: "Use an existing text command",
    fields: [
      {
        name: "text",
        description: "Text command, such as agents or start <ID>",
        kind: "string",
        required: true,
        maxLength: 6000,
      },
    ],
  },
];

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
