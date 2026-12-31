import type { IconName } from "../icons.tsx";

/* What the console's Settings hold. What was spent is added up from the runs in demo.ts. */

export type SettingsPage =
  | "workspace"
  | "usage"
  | "members"
  | "connections"
  | "credentials"
  | "keys"
  | "agents";

export const settingsPages: {
  id: SettingsPage;
  name: string;
  icon: IconName;
  /** The heading it stands under. */
  group: "Workspace" | "Access and security" | "Integrations";
}[] = [
  { id: "workspace", name: "General", icon: "settings", group: "Workspace" },
  { id: "usage", name: "Usage and billing", icon: "card", group: "Workspace" },
  { id: "members", name: "Members", icon: "user", group: "Workspace" },
  {
    id: "agents",
    name: "Agent access",
    icon: "terminal",
    group: "Access and security",
  },
  {
    id: "keys",
    name: "AI provider keys",
    icon: "key",
    group: "Access and security",
  },
  {
    id: "credentials",
    name: "Credentials",
    icon: "key",
    group: "Access and security",
  },
  {
    id: "connections",
    name: "Connections",
    icon: "plug",
    group: "Integrations",
  },
];

/** The most a workspace spends in a month, in dollars, and how many tests run at once. */
export const allowance = { monthly: 100, atOnce: 2 };
/** What a run may cost unless someone changes it, in dollars. */
export const RUN_COST_LIMIT = 2.5;

export const roles = ["Administrator", "Operator", "Viewer", "Billing"];
export const members = [
  { name: "Priya Nair", role: "Administrator" },
  { name: "Tom Reyes", role: "Operator" },
  { name: "Mei Lin", role: "Operator" },
  { name: "Dan Okoye", role: "Viewer" },
];

export const limits = [
  {
    id: "minutes",
    name: "Time",
    does: "",
    value: 120,
    min: 10,
    max: 1440,
    step: 10,
    unit: "min",
  },
  {
    id: "cost",
    name: "Cost",
    does: "Late usage can add more",
    value: RUN_COST_LIMIT,
    min: 0.5,
    max: 1000,
    step: 0.5,
    unit: "dollars",
  },
  {
    id: "findings",
    name: "Findings",
    does: "",
    value: 10,
    min: 1,
    max: 50,
    step: 1,
    unit: "findings",
  },
] as const;

export const integrations: {
  id: string;
  name: string;
  does: string;
  group: "Bug alerts" | "Issue trackers" | "Deployment runs";
  on: boolean;
  where: string;
  places?: string[];
}[] = [
  {
    group: "Deployment runs",
    id: "github",
    name: "GitHub",
    does: "Tests pull requests and opens draft fixes",
    on: true,
    where: "3 repositories",
  },
  {
    group: "Bug alerts",
    id: "slack",
    name: "Slack",
    does: "New bugs, posted to a channel",
    on: true,
    where: "#checkout",
    places: ["#checkout", "#bugs", "#releases"],
  },
  {
    group: "Bug alerts",
    id: "discord",
    name: "Discord",
    does: "New bugs, posted to a channel",
    on: false,
    where: "#bugs",
    places: ["#bugs", "#general"],
  },
  {
    group: "Issue trackers",
    id: "linear",
    name: "Linear",
    does: "Issues from findings, with their status in sync",
    on: true,
    where: "Shop team",
    places: ["Shop team", "Platform team"],
  },
  {
    group: "Issue trackers",
    id: "jira",
    name: "Jira",
    does: "Issues from findings",
    on: false,
    where: "SHOP",
    places: ["SHOP", "HELP"],
  },
  {
    group: "Bug alerts",
    id: "webhooks",
    name: "Webhook",
    does: "New bugs, sent to your own server",
    on: false,
    where: "1 address",
  },
];

export const logins = [
  { name: "Returning customer", project: "Sundry shop" },
  { name: "New customer", project: "Sundry shop" },
  { name: "Store manager", project: "Sundry API" },
];

/** `ends` are the last characters of the key in use. */
export const providers = [
  { id: "openai", name: "OpenAI", ends: "7f2k" },
  { id: "anthropic", name: "Anthropic", ends: "" },
  { id: "google", name: "Google", ends: "" },
];

/** From luxagent.dev/llms.txt. */
export const agentAccess = {
  mcp: "https://luxagent.dev/mcp",
  agents: [
    {
      name: "Claude Code",
      command: "claude mcp add --transport http lux https://luxagent.dev/mcp",
      after: "Then run /mcp to sign in.",
    },
    {
      name: "Codex",
      command: "codex mcp add lux --url https://luxagent.dev/mcp",
      after: "Sign in when the browser opens.",
    },
  ],
  cli: "Use the lux command line tool to test an app on localhost, from the computer it runs on.",
};
