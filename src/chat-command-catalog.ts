type Field = {
  name: string;
  description: string;
  kind: "string" | "integer";
  required?: boolean;
  maxLength?: number;
  autocomplete?: boolean;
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

// Only the main tasks appear in Discord's /lux list. Hidden commands keep their
// text form through /lux command (keys, launch …) and /lux home buttons.
export const discordSlashCommands: readonly Command[] = [
  {
    name: "home",
    description: "Open Lux: run, create, results and account settings",
  },
  { name: "help", description: "Show what Lux can do", hidden: true },
  {
    name: "run",
    description: "Start an agent or choose one",
    fields: [
      {
        name: "agent",
        description: "Saved agent name or ID",
        kind: "string",
        maxLength: 200,
        autocomplete: true,
      },
      {
        name: "key",
        description: "Billing key alias for this run",
        kind: "string",
        maxLength: 40,
        autocomplete: true,
      },
    ],
  },
  {
    name: "projects",
    description: "List projects",
    fields: [page],
    hidden: true,
  },
  { name: "create", description: "Start an investigation with a form" },
  { name: "runs", description: "List runs", fields: [page] },
  {
    name: "agents",
    description: "Choose a saved agent",
    fields: [page],
    hidden: true,
  },
  { name: "keys", description: "List saved billing keys", hidden: true },
  {
    name: "key",
    description: "Choose an agent billing key",
    fields: [
      {
        name: "agent",
        description: "Saved agent name or ID",
        kind: "string",
        required: true,
        maxLength: 200,
        autocomplete: true,
      },
      {
        name: "key",
        description: "Billing key alias, or reset",
        kind: "string",
        required: true,
        maxLength: 40,
        autocomplete: true,
      },
    ],
    hidden: true,
  },
  {
    name: "default-key",
    description: "Set a provider billing key default",
    fields: [
      {
        name: "provider",
        description: "openai, anthropic, or google",
        kind: "string",
        required: true,
        maxLength: 20,
      },
      {
        name: "key",
        description: "Saved billing key alias",
        kind: "string",
        required: true,
        maxLength: 40,
        autocomplete: true,
      },
    ],
    hidden: true,
  },
  { name: "models", description: "List accepted models", hidden: true },
  {
    name: "model",
    description: "Show or change an agent model",
    fields: [
      {
        name: "agent",
        description: "Saved agent name or ID",
        kind: "string",
        required: true,
        maxLength: 200,
        autocomplete: true,
      },
      {
        name: "model",
        description: "Model for future runs",
        kind: "string",
        maxLength: 100,
        autocomplete: true,
      },
    ],
    hidden: true,
  },
  {
    name: "default-model",
    description: "Show or change your default model",
    fields: [
      {
        name: "model",
        description: "Model for new agents, or reset",
        kind: "string",
        maxLength: 100,
        autocomplete: true,
      },
    ],
    hidden: true,
  },
  {
    name: "launch",
    description: "Investigate a repository or app in one command",
    fields: [
      {
        name: "target",
        description: "GitHub repository or app address",
        kind: "string",
        required: true,
        maxLength: 500,
      },
      {
        name: "model",
        description: "Model for this agent",
        kind: "string",
        maxLength: 100,
        autocomplete: true,
      },
      {
        name: "key",
        description: "Billing key alias for this agent",
        kind: "string",
        maxLength: 40,
        autocomplete: true,
      },
      {
        name: "settings",
        description:
          "Optional agent settings as JSON, including model and limits",
        kind: "string",
        maxLength: 4000,
      },
    ],
    hidden: true,
  },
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
        name: "dollars",
        description: "Monthly spending limit in dollars",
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
    description: "Run a text command, such as keys or launch <URL>",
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
