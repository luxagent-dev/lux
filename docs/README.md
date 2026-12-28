# Repository map

Start with [Contributing](../CONTRIBUTING.md) for setup, checks, and review.

| Task                            | Where to look                                                                                                                                                                                                                                          |
| ------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Edit a website guide            | [Guide Markdown](../content/guides/) supplies both the [website list](<../app/(public)/guides/page.tsx>) and [Markdown output](../app/public-markdown.ts). [Public page browser checks](../test/search-pages-browser.ts) cover navigation and content. |
| Change the dashboard            | [The workspace route](../app/dashboard/) resolves the address and identity. [The workspace view](../app/workspace-view.tsx) mounts [the dashboard](../web/app.tsx) and binds its API client.                                                           |
| Change an API operation         | [Next.js routes](../app/api/) handle HTTP. [Runtime and domain code](../src/) own behavior, including [workspace access](../src/workspace-access.ts). Check the dashboard, REST, and MCP callers affected by the operation.                            |
| Change a worker or schema       | Start with the [worker entry point](../src/worker.ts), [migrations](../migrations/), and [deployment instructions](../DEPLOYMENT.md).                                                                                                                  |
| Find a check or troubleshoot CI | Start with [package scripts](../package.json), then [tests and fixtures](../test/), [tooling](../scripts/), and [GitHub workflows](../.github/workflows/).                                                                                             |

Use [AGENTS.md](../AGENTS.md) for repository rules, [DESIGN.md](../DESIGN.md) for interface rules, and [SECURITY.md](../SECURITY.md) to report vulnerabilities.
