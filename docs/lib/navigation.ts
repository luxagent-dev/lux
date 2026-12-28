/** The sidebar, in reading order. Each page has a file in content/. */
export type NavigationPage = { title: string; href: string };
export type NavigationGroup = { title: string; pages: NavigationPage[] };

export const navigation: NavigationGroup[] = [
  {
    title: "Get started",
    pages: [
      { title: "Overview", href: "/" },
      { title: "Quickstart", href: "/quickstart" },
      { title: "Pay for runs", href: "/payment" },
    ],
  },
  {
    title: "Find and fix bugs",
    pages: [
      { title: "How a run works", href: "/runs" },
      { title: "Findings", href: "/findings" },
      { title: "Get a draft fix", href: "/draft-fixes" },
      { title: "Check a fix", href: "/check-fixes" },
      { title: "Test a running app", href: "/running-apps" },
      { title: "Test pull requests", href: "/pull-requests" },
    ],
  },
  {
    title: "Schedules and limits",
    pages: [
      { title: "Run on a schedule", href: "/schedules" },
      { title: "Limit what Lux spends", href: "/limits" },
    ],
  },
  {
    title: "Connections",
    pages: [
      { title: "GitHub", href: "/github" },
      { title: "Slack and Discord", href: "/slack-and-discord" },
      { title: "Linear and Jira", href: "/linear-and-jira" },
      { title: "Webhooks and email", href: "/webhooks-and-email" },
    ],
  },
  {
    title: "Workspaces",
    pages: [
      { title: "Members and roles", href: "/members" },
      { title: "Data and retention", href: "/data" },
    ],
  },
  {
    title: "Coding agents",
    pages: [
      { title: "Connect a coding agent", href: "/coding-agents" },
      { title: "MCP server", href: "/mcp" },
    ],
  },
  {
    title: "API",
    pages: [
      { title: "Tokens and errors", href: "/api" },
      { title: "Agents and projects", href: "/api/agents" },
      { title: "Runs", href: "/api/runs" },
      { title: "Findings", href: "/api/findings" },
      { title: "Command line", href: "/command-line" },
    ],
  },
  {
    title: "Host it yourself",
    pages: [
      { title: "On a server", href: "/self-host" },
      { title: "Settings", href: "/self-host/settings" },
      { title: "On your computer", href: "/self-host/local" },
    ],
  },
];

const written = navigation.flatMap(({ title, pages }) =>
  pages.map((page) => ({ ...page, group: title })),
);

/** The group a page is in, and the pages before and after it. */
export function placeOf(href: string) {
  const at = written.findIndex((page) => page.href === href);
  if (at < 0) throw new Error(`Add ${href} to lib/navigation.ts.`);
  return {
    title: written[at]!.title,
    group: written[at]!.group,
    before: written[at - 1],
    after: written[at + 1],
  };
}
