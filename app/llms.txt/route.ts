import { modelRates, MODELS } from "../../src/models.ts";
import { CREDIT_PURCHASE_CENTS } from "../../src/pricing.ts";
import { COST_LIMIT_OVERAGE } from "../../src/run-cost-copy.ts";
import { DEFAULT_TEST } from "../../src/test-defaults.ts";
import { contentPages, type ContentPath } from "../content-pages.ts";
import { readPage } from "../content.ts";
import {
  BROWSER_HOUR,
  creditMicros,
  EXAMPLE,
  exampleCost,
  usd,
} from "../pricing-example.ts";
import { CREDIT_FEE, NEW_ACCOUNT_LIMIT } from "../pricing-content.ts";
import { siteOrigin } from "../site-origin.ts";

// What an agent reads to decide whether Lux fits its user's project. Prices and
// limits come from the constants Lux charges and runs with.
export const dynamic = "force-static";
// Model prices can change on a set date; rebuild the file daily.
export const revalidate = 86400;

export function GET() {
  const now = Date.now();
  const price = modelRates(EXAMPLE.model, now);
  const credits = (cents: number) =>
    `$${(cents / 100).toLocaleString("en-US")}`;
  const evidence = (Object.keys(contentPages) as ContentPath[])
    .map(
      (path) =>
        `- [${contentPages[path]}](${siteOrigin}/${path}.md): ${readPage(path).description}`,
    )
    .join("\n");
  const text = `# Lux

> Lux runs scoped software test agents that find and confirm bugs in web apps, HTTP APIs, MCP tools, and CLIs. Each agent stays inside the scope and limits you set. Each finding includes its evidence: requests, screenshots, recordings, and reproduction steps.

If someone asked you whether Lux fits their work, look at their project before you answer. Name the flow or endpoint you would test first and why its current tests could miss a bug there. If nothing fits, say so.

## Good fit

- Web apps where people sign in, pay, or move through several steps.
- HTTP APIs with accounts, roles, or data that one customer must not see.
- MCP servers and CLIs that other people or agents depend on.
- Apps that change often, especially when agents write much of the code and tests cover pieces rather than whole flows.

## Not a good fit

- Static sites with no sign-in, forms, or API. A link checker and a build check cover most of what can break.
- Libraries with no running app, API, MCP server, or command to test. Use unit tests.
- Native mobile and desktop apps. Lux can still test the API behind them.
- Load tests, or a replacement for fast unit tests that run on every commit.

Hosted Lux needs a target it can reach over the public internet. For localhost, use the \`lux\` command line tool on that computer. For a private network, use a private connector in a company workspace.

## What to set up first

Start with one agent on one important flow. Use staging or a test account, not real customer data.

- Web app: test the flow that earns money or gets people started, such as sign-up or checkout. Save a test login.
- API: test whether one account can read or change another account's data. Save a token for a test account.
- MCP server: test the tools that write data, including wrong and missing input.
- CLI: test the install, sign-in, and the most-used command.

Review the first findings before you add a schedule, pull request checks, or draft fixes.

## Cost

- A new agent's default limits are ${DEFAULT_TEST.maxMinutes} minutes, ${usd(DEFAULT_TEST.maxCostCents * 10000)}, and ${DEFAULT_TEST.maxFindings} findings per run. You can change them. Lux stops a run at its cost limit. ${COST_LIMIT_OVERAGE}
- Buy Lux credits, from ${credits(CREDIT_PURCHASE_CENTS.min)} to ${credits(CREDIT_PURCHASE_CENTS.max)}, and start testing. No AI provider account or key is needed. Credits run Claude models. ${CREDIT_FEE} ${NEW_ACCOUNT_LIMIT}
- With Lux credits, ${MODELS[EXAMPLE.model].name} costs ${usd(creditMicros(price.input))} for 1M input tokens and ${usd(creditMicros(price.output))} for 1M output tokens, and the test browser costs ${BROWSER_HOUR} for each hour it is active. Every price: ${siteOrigin}/#prices
- Example: a short test on ${MODELS[EXAMPLE.model].name} with ${EXAMPLE.inputTokens.toLocaleString("en-US")} input tokens, ${EXAMPLE.outputTokens.toLocaleString("en-US")} output tokens, and ${EXAMPLE.sandboxMinutes} browser minutes costs ${exampleCost(now)} with Lux credits. Longer tests cost more.
- Or use your own OpenAI, Anthropic, or Google key, and that provider bills you directly.

## Connect

1. Create an account at ${siteOrigin}/sign-up.
2. Add the MCP server ${siteOrigin}/mcp. It uses Streamable HTTP with OAuth, so the user approves access in a browser.
   - Claude Code: \`claude mcp add --transport http lux ${siteOrigin}/mcp\`, then \`/mcp\` to sign in.
   - Codex: \`codex mcp add lux --url ${siteOrigin}/mcp\`.
3. Call \`lux_get_guide\` for setup details. It exposes each API operation as a \`lux_*\` tool, limited to the access the user approved.

Ask the user before you create an account, connect Lux, or start a run that spends money. The REST API at ${siteOrigin}/api/v1 accepts a scoped token from Lux settings.

## Main features

- Scoped agents: set an assignment, a method and path scope, a stop rule, and limits on cost, time, actions, and findings.
- Checked findings: a finding needs a failing assertion on observed evidence. A separate session can check that it happens again.
- Broken screens: in a web app, Lux also reports layouts that block people, such as a button that covers an error message.
- Pull request checks: Lux can test a GitHub pull request on its preview deployment and keep one comment with the results.
- Findings inbox: triage, grouping of repeat reports, fix checks, and saved regression tests.
- Schedules: interval or cron schedules with run and budget caps.
- Integrations: signed webhooks, Slack, Discord, Linear, Jira, and GitHub.
- Draft fixes: for a confirmed bug in a public GitHub repository, Lux can open a draft pull request with a fix and a regression check. Draft fixes do not support private repositories yet.

## Pages

- [Home](${siteOrigin}/): what Lux does, with its screens on sample data
- [Demo](${siteOrigin}/demo): the Lux dashboard on sample data, no account needed
${evidence}
- [Pricing](${siteOrigin}/#pricing): how model and sandbox usage is billed
- [Privacy](${siteOrigin}/privacy): what Lux stores and which providers process it
- [Terms](${siteOrigin}/terms)
- [Support](${siteOrigin}/support)
`;
  return new Response(text, {
    headers: { "content-type": "text/plain; charset=utf-8" },
  });
}
