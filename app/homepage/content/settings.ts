import type { IconName } from "../icons.tsx";

/* What the console's Settings hold. What was spent is added up from the runs in demo.ts. */

export type SettingsPage =
  | "workspace"
  | "usage"
  | "connections"
  | "credentials"
  | "keys"
  | "tokens"
  | "agents";

export const settingsPages: {
  id: SettingsPage;
  name: string;
  icon: IconName;
}[] = [
  { id: "workspace", name: "Workspace", icon: "settings" },
  { id: "usage", name: "Usage and billing", icon: "card" },
  { id: "connections", name: "Connections", icon: "plug" },
  { id: "credentials", name: "Credentials", icon: "user" },
  { id: "keys", name: "AI provider keys", icon: "key" },
  { id: "tokens", name: "API tokens", icon: "shield" },
  { id: "agents", name: "Agent access", icon: "terminal" },
];

/** Credits bought so far, in dollars. */
export const purchases = [{ daysAgo: 12, amount: 25 }];
/** The least and most one purchase can be, in dollars, and a few to pick from. */
export const purchase = { min: 1, max: 500, presets: [5, 10, 25, 50] };
/** What a run may cost unless someone changes it, in dollars. */
export const RUN_COST_LIMIT = 2.5;

export const members = [
  { name: "Priya Nair", role: "Owner" },
  { name: "Tom Reyes", role: "Admin" },
  { name: "Mei Lin", role: "Member" },
  { name: "Dan Okoye", role: "Member" },
];

export const limits = [
  {
    id: "minutes",
    name: "Time",
    does: "",
    value: 120,
    min: 10,
    max: 240,
    step: 10,
    unit: "min",
  },
  {
    id: "cost",
    name: "Cost",
    does: "Late usage can add a little more",
    value: RUN_COST_LIMIT,
    min: 0.5,
    max: 20,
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
  on: boolean;
  where: string;
  places?: string[];
}[] = [
  {
    id: "github",
    name: "GitHub",
    does: "Draft fixes arrive as pull requests",
    on: true,
    where: "3 repositories",
  },
  {
    id: "slack",
    name: "Slack",
    does: "New findings, as they are confirmed",
    on: true,
    where: "#checkout",
    places: ["#checkout", "#bugs", "#releases"],
  },
  {
    id: "discord",
    name: "Discord",
    does: "New findings, as they are confirmed",
    on: false,
    where: "#bugs",
    places: ["#bugs", "#general"],
  },
  {
    id: "linear",
    name: "Linear",
    does: "An issue for each finding you accept",
    on: true,
    where: "Shop team",
    places: ["Shop team", "Platform team"],
  },
  {
    id: "jira",
    name: "Jira",
    does: "An issue for each finding you accept",
    on: false,
    where: "SHOP",
    places: ["SHOP", "HELP"],
  },
  {
    id: "webhooks",
    name: "Signed webhooks",
    does: "Every result, sent to your own server",
    on: false,
    where: "1 address",
  },
];

export const logins = [
  {
    name: "Returning customer",
    project: "Sundry shop",
    used: "Checkout, 12 min ago",
  },
  {
    name: "New customer",
    project: "Sundry shop",
    used: "Delivery address, 1d ago",
  },
  {
    name: "Store manager",
    project: "Sundry API",
    used: "Order history, 2d ago",
  },
];

/** `ends` are the last characters of the key in use. Without a key, runs use credits. */
export const providers = [
  { id: "openai", name: "OpenAI", ends: "" },
  { id: "anthropic", name: "Anthropic", ends: "" },
  { id: "google", name: "Google", ends: "" },
];

export const scopes = ["Read findings and runs", "Start runs", "Full access"];
export const tokens = [
  { name: "Release checks", scope: "Start runs", used: "2h ago", ends: "8c1d" },
  {
    name: "Weekly report",
    scope: "Read findings and runs",
    used: "3d ago",
    ends: "02be",
  },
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
