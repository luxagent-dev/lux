/**
 * The sidebar, in reading order. Each page has a file in content/. The parts of
 * an API page are its operations; a test compares them with the page.
 */
export type Method = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
export type NavigationPage = (
  | { icon: string; logo?: never }
  | { logo: string; icon?: never }
) & {
  title: string;
  href: string;
  /** An address with # is a part of the page above. */
  children?: { title: string; href: string; method?: Method }[];
};
export type NavigationGroup = { title: string; pages: NavigationPage[] };

export const API_GROUP = "API reference";

export const navigation: NavigationGroup[] = [
  {
    title: "Get started",
    pages: [
      { title: "Overview", href: "/", icon: "book" },
      { title: "Quickstart", href: "/quickstart", icon: "rocket" },
      { title: "Pay for runs", href: "/payment", icon: "card" },
    ],
  },
  {
    title: "Find and fix bugs",
    pages: [
      { title: "How a run works", href: "/runs", icon: "play" },
      { title: "Findings", href: "/findings", icon: "bug" },
      { title: "Get a draft fix", href: "/draft-fixes", icon: "wrench" },
      { title: "Check a fix", href: "/check-fixes", icon: "done" },
      { title: "Test a running app", href: "/running-apps", icon: "browser" },
      { title: "Test pull requests", href: "/pull-requests", icon: "pull" },
    ],
  },
  {
    title: "Schedules and limits",
    pages: [
      { title: "Run on a schedule", href: "/schedules", icon: "clock" },
      { title: "Limit what Lux spends", href: "/limits", icon: "gauge" },
    ],
  },
  {
    title: "Connections",
    pages: [
      { title: "Slack", href: "/slack", logo: "slack" },
      { title: "GitHub", href: "/github", logo: "github" },
      { title: "Linear", href: "/linear", logo: "linear" },
      { title: "Jira", href: "/jira", logo: "jira" },
      { title: "Discord", href: "/discord", logo: "discord" },
      { title: "Email", href: "/email", logo: "gmail" },
      { title: "Webhooks", href: "/webhooks", logo: "webhooks" },
      { title: "Coding agents", href: "/coding-agents", logo: "claude" },
    ],
  },
  {
    title: "Workspaces",
    pages: [
      { title: "Members and roles", href: "/members", icon: "people" },
      { title: "Data and retention", href: "/data", icon: "database" },
    ],
  },
  {
    title: "MCP and command line",
    pages: [
      { title: "MCP server", href: "/mcp", icon: "plug" },
      { title: "Command line", href: "/command-line", icon: "terminal" },
    ],
  },
  {
    title: API_GROUP,
    pages: [
      { title: "Tokens and errors", href: "/api", icon: "key" },
      {
        title: "Agents and projects",
        href: "/api/agents",
        icon: "folder",
        children: [
          {
            title: "Create and start",
            href: "/api/agents#create-both-and-start",
            method: "POST",
          },
          {
            title: "Change an agent",
            href: "/api/agents#settings-of-an-agent",
            method: "PATCH",
          },
          {
            title: "Default model",
            href: "/api/agents#change-the-default-model",
            method: "PATCH",
          },
          {
            title: "List agents",
            href: "/api/agents#list-agents",
            method: "GET",
          },
          {
            title: "Change a project",
            href: "/api/agents#change-a-project",
            method: "PATCH",
          },
          { title: "Delete", href: "/api/agents#delete", method: "DELETE" },
        ],
      },
      {
        title: "Runs",
        href: "/api/runs",
        icon: "folder",
        children: [
          { title: "Start", href: "/api/runs#start-a-run", method: "POST" },
          {
            title: "Check first",
            href: "/api/runs#check-before-you-start",
            method: "POST",
          },
          { title: "Read", href: "/api/runs#read-a-run", method: "GET" },
          {
            title: "Read the cost",
            href: "/api/runs#read-the-cost",
            method: "GET",
          },
          {
            title: "Control",
            href: "/api/runs#pause-resume-stop-or-guide-a-run",
            method: "POST",
          },
          {
            title: "Cancel",
            href: "/api/runs#cancel-a-waiting-run",
            method: "DELETE",
          },
        ],
      },
      {
        title: "Findings",
        href: "/api/findings",
        icon: "folder",
        children: [
          {
            title: "Search",
            href: "/api/findings#list-findings",
            method: "POST",
          },
          { title: "Read", href: "/api/findings#read-one", method: "GET" },
          {
            title: "Change the state",
            href: "/api/findings#change-its-state",
            method: "PUT",
          },
          {
            title: "Check a fix",
            href: "/api/findings#check-a-fix",
            method: "POST",
          },
          {
            title: "Draft a fix",
            href: "/api/findings#ask-for-a-draft-fix",
            method: "POST",
          },
          {
            title: "Project issue settings",
            href: "/api/findings#project-issue-settings",
            method: "GET",
          },
          {
            title: "Preview an issue",
            href: "/api/findings#preview-an-issue",
            method: "POST",
          },
          {
            title: "Create or link an issue",
            href: "/api/findings#create-or-link-an-issue",
            method: "POST",
          },
        ],
      },
    ],
  },
  {
    title: "Host it yourself",
    pages: [
      {
        title: "On a server",
        href: "/self-host",
        icon: "server",
        children: [{ title: "Settings", href: "/self-host/settings" }],
      },
      { title: "On your computer", href: "/self-host/local", icon: "laptop" },
    ],
  },
];

type Listed = { title: string; href: string; group: string; parent?: string };

/** Every page, without the parts of a page. */
export const listed: Listed[] = navigation.flatMap(({ title: group, pages }) =>
  pages.flatMap(({ title, href, children = [] }) => [
    { title, href, group },
    ...children
      .filter((child) => !child.href.includes("#"))
      .map((child) => ({ ...child, group, parent: href })),
  ]),
);

/** The group a page is in, and the pages around it. */
export function placeOf(href: string) {
  const at = listed.findIndex((page) => page.href === href);
  if (at < 0) throw new Error(`Add ${href} to lib/navigation.ts.`);
  const page = listed[at]!;
  return {
    ...page,
    above: [
      {
        title: page.group,
        href: listed.find(({ group }) => group === page.group)!.href,
      },
      ...listed.filter((other) => other.href === page.parent),
    ],
    before: listed[at - 1],
    after: listed[at + 1],
  };
}
