/**
 * The sidebar, in reading order. A page with a `href` has a file in content/.
 * One without is planned: previews show its name, and production leaves it out.
 */
export type NavigationPage = { title: string; href?: string };
export type NavigationGroup = { title: string; pages: NavigationPage[] };

export const navigation: NavigationGroup[] = [
  {
    title: "Get started",
    pages: [
      { title: "Overview", href: "/" },
      { title: "Quickstart", href: "/quickstart" },
      { title: "Pay for runs" },
    ],
  },
  {
    title: "Find and fix bugs",
    pages: [
      { title: "How a run works" },
      { title: "Read a finding" },
      { title: "Triage findings" },
      { title: "Get a draft fix" },
      { title: "Check a fix" },
      { title: "Test a running app" },
      { title: "Test pull requests" },
    ],
  },
  {
    title: "Schedules and limits",
    pages: [{ title: "Run on a schedule" }, { title: "Limit what Lux spends" }],
  },
  {
    title: "Connections",
    pages: [
      { title: "GitHub" },
      { title: "Slack" },
      { title: "Discord" },
      { title: "Linear" },
      { title: "Jira" },
      { title: "Webhooks and email" },
    ],
  },
  {
    title: "Workspaces",
    pages: [{ title: "Members and roles" }, { title: "Data and retention" }],
  },
  {
    title: "Coding agents",
    pages: [{ title: "Claude Code and Codex" }, { title: "MCP server" }],
  },
  {
    title: "API",
    pages: [
      { title: "Tokens and errors" },
      { title: "Projects and agents" },
      { title: "Runs", href: "/api/runs" },
      { title: "Findings" },
      { title: "Command line" },
    ],
  },
  {
    title: "Host it yourself",
    pages: [
      { title: "On your computer" },
      { title: "On a server" },
      { title: "Settings" },
    ],
  },
];

const live = process.env.VERCEL_ENV === "production";
export const sidebar = live
  ? navigation
      .map((group) => ({
        ...group,
        pages: group.pages.filter(({ href }) => href),
      }))
      .filter(({ pages }) => pages.length)
  : navigation;

const written = navigation.flatMap(({ title, pages }) =>
  pages.flatMap((page) =>
    page.href ? [{ title: page.title, href: page.href, group: title }] : [],
  ),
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
