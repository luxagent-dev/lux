import { CREDIT_PURCHASE_CENTS } from "../../src/pricing.ts";
import { COST_LIMIT_OVERAGE } from "../../src/run-cost-copy.ts";
import { DEFAULT_TEST } from "../../src/test-defaults.ts";
import { readPosts } from "../blog.ts";
import { contentPages, type ContentPath } from "../content-pages.ts";
import { readPage } from "../content.ts";
import { usd } from "../pricing-example.ts";
import { siteOrigin } from "../site-origin.ts";

// What an agent reads to decide whether Lux fits its user's project. Prices and
// limits come from the constants Lux charges and runs with.
export const dynamic = "force-static";

export function GET() {
  const credits = (cents: number) =>
    `$${(cents / 100).toLocaleString("en-US")}`;
  const guides = (Object.keys(contentPages) as ContentPath[])
    .map(
      (path) =>
        `- [${contentPages[path]}](${siteOrigin}/${path}.md): ${readPage(path).description}`,
    )
    .join("\n");
  const posts = readPosts()
    .map(
      ({ slug, title, description }) =>
        `- [${title}](${siteOrigin}/blog/${slug}.md): ${description}`,
    )
    .join("\n");
  const text = `# Lux

> Lux is an autonomous agent that finds and fixes bugs in your codebase. It reads a public GitHub repository, on a schedule or on demand, and reports each bug with the lines that are wrong, the root cause, steps to reproduce, and a suggested fix.

Nothing has to be running. Lux reads the code and does not run it. If the software is running somewhere, Lux can also check bugs there: in a web app, HTTP API, MCP server, or CLI. Those findings include requests, screenshots, or recordings.

If someone asked you whether Lux fits their work, look at their project before you answer. Explain what its current tests could miss. If nothing fits, say so.

## Good fit

- Public GitHub repositories, libraries included, where a wrong result, lost data, or a missed check would hurt someone.
- Code that changes often, especially when agents write much of it and tests cover pieces rather than whole flows.
- Running web apps where people sign in, pay, or move through several steps.
- Running HTTP APIs with accounts, roles, or data that one customer must not see.
- MCP servers and CLIs that other people or agents depend on.

## Not a good fit

- Tests of native mobile and desktop apps. Lux can read their public code, or test the API behind them.
- Load tests, or a replacement for fast unit tests that run on every commit.

To test running software, hosted Lux needs a target it can reach over the public internet. For localhost, use the \`lux\` command line tool on that computer. For a private network, use a private connector in a company workspace.

## What to set up first

Start with one agent.

- Public repository: create a project with the repository's address as its \`origin\`, such as \`https://github.com/owner/repository\`. Set the agent's \`branch\` to read another branch than the default. Lux decides where to look, so don't ask the user for an area.

To check running software, start with one important flow. Use staging or a test account, not real customer data. If its code is public, set \`sourceRepository\` on the project so Lux reads the code first.

- Web app: test the flow that earns money or gets people started, such as sign-up or checkout. Save a test login.
- API: test whether one account can read or change another account's data. Save a token for a test account.
- MCP server: test the tools that write data, including wrong and missing input.
- CLI: test the install, sign-in, and the most-used command.

Review the first findings before you add a schedule, pull request checks, or draft fixes.

## Cost

- A new agent's default limits are ${DEFAULT_TEST.maxMinutes} minutes, ${usd(DEFAULT_TEST.maxCostCents / 100)}, and ${DEFAULT_TEST.maxFindings} findings per run. You can change them. Lux stops a run at its cost limit. ${COST_LIMIT_OVERAGE}
- Buy Lux credits, from ${credits(CREDIT_PURCHASE_CENTS.min)} to ${credits(CREDIT_PURCHASE_CENTS.max)}, and start testing. No AI provider account or key is needed. Credits run Claude models.
- Or use your own OpenAI, Anthropic, or Google key, and that provider bills you directly.

## Connect

1. Create an account at ${siteOrigin}/sign-up.
2. Add the MCP server ${siteOrigin}/mcp. It uses Streamable HTTP with OAuth, so the user approves access in a browser.
3. Call \`lux_get_guide\` for setup details. Use the tools the user approved.

Ask the user before you create an account, connect Lux, or start a run that spends money.

For the REST API, open your personal workspace menu → Workspace settings (Settings on a phone) → Lux API tokens → Create token. Name it, choose Run tests and select Generate token. Save it now. Lux shows it once.
Read the [API guide](${siteOrigin}/api/v1) with \`GET\` and the header \`Authorization: Bearer <token>\`.

## Main features

- Repository investigations: Lux reads the newest commit of a public GitHub repository. Later runs link a repeat to the first report.
- Runs without a pull request: start one yourself, or set an interval or cron schedule with run and budget caps. Pay for scheduled runs with Lux credits or your own key.
- Running software: Lux can read the public code first, then try what it suspects in a web app, API, MCP server, or CLI. Only hosted runs read code.
- Checked findings: for code, Lux checks that the quoted lines are in the repository. For running software, a finding needs a failing assertion on observed evidence. A second agent can check either one again.
- Draft fixes: for a bug in a web app whose code is in a public GitHub repository, Lux can open a draft pull request with a fix and a regression check. Draft fixes do not support private repositories yet.
- Findings inbox: triage, grouping of repeat reports, fix checks, and saved regression tests.
- Limits: set the cost, time, and number of findings for each run.
- Pull request checks: Lux can test a GitHub pull request on its preview deployment and keep one comment with the results.

## Pages

- [Docs](https://docs.luxagent.dev/llms.txt): setup, runs, findings and the API
- [Home](${siteOrigin}/home.md): what Lux does, with its screens on sample data
- [Demo](${siteOrigin}/demo): the Lux dashboard on sample data, no account needed
- [Guides](${siteOrigin}/guides.md): how to find bugs with Lux and keep them fixed
${guides}
- [Blog](${siteOrigin}/blog.md): every post
${posts}
- [Pricing](${siteOrigin}/#pricing): the two ways to pay
- [Privacy](${siteOrigin}/privacy.md): what Lux stores and which providers process it
- [Terms](${siteOrigin}/terms.md)
- [Support](${siteOrigin}/support.md)
- [Source on GitHub](https://github.com/luxagent-dev/lux): source-available, for noncommercial use
`;
  return new Response(text, {
    headers: { "content-type": "text/plain; charset=utf-8" },
  });
}
