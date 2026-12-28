// The public evidence pages and guides. Each page's words and data live in one
// Markdown file under content/, which agents can read at the page's address
// plus ".md". The pages are built from these files, so a file that a page can't
// read stops the build.
export const contentPages = {
  results: "Bugs Lux found, and how often it was right",
  "guides/investigate-a-repository": "Find bugs in a GitHub repository",
  "guides/claude-code-and-codex": "Use Lux in Claude Code and Codex",
  "guides/beyond-code-review": "Find bugs outside the pull request",
  "guides/keep-bugs-fixed": "Keep a fixed bug from coming back",
  "guides/preview-deployments": "Test preview deployments",
  "guides/test-mcp-server": "Test an MCP server",
} as const;
export type ContentPath = keyof typeof contentPages;

export const guidePaths = (Object.keys(contentPages) as ContentPath[]).filter(
  (path) => path.startsWith("guides/"),
);

export const markdownPages = [
  ...Object.keys(contentPages),
  "home",
  "guides",
  "privacy",
  "terms",
  "support",
];

export const includeHomePricing = false;
