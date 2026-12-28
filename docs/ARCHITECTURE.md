# Lux architecture

Use this guide to find the code that owns a change and the smallest check that exercises it. See [Contributing](../CONTRIBUTING.md) for setup, [AGENTS.md](../AGENTS.md) for repository rules, and [DESIGN.md](../DESIGN.md) for interface changes.

## Start at the entry point

```text
Public request → app/ page or Markdown route → content/ and public/
Workspace address → app/ identity and page shell → web/ dashboard
Dashboard, REST or MCP request → app/ adapter → src/ policy and domain → storage
Worker process → src/worker.ts → run-scoped API and execution
```

- [`app/`](../app/) owns Next.js routing, session entry points, HTTP adapters, and public and account screens. The [workspace route](../app/dashboard/[workspace]/[[...path]]/page.tsx) resolves an address and identity through [`open-page.ts`](../src/open-page.ts). It hands the opened workspace to [`workspace-page.tsx`](../app/workspace-page.tsx), [`workspace.tsx`](../app/workspace.tsx), and [`workspace-view.tsx`](../app/workspace-view.tsx). The view binds the workspace API client and mounts the dashboard.
- [`web/`](../web/) owns the interactive dashboard, its view state, and its API client. [`web/main.tsx`](../web/main.tsx) also mounts the dashboard in the local browser test bundle. Browser-safe domain types and pure rules can come from `src/`, as [`schedule-key.tsx`](../web/schedule-key.tsx) does. Keep database, provider credential, and server-only imports behind the API boundary.
- [`src/`](../src/) owns authorization, shared validation, stored state, and execution. [`src/worker.ts`](../src/worker.ts) starts the worker. Schema changes go in [`migrations/`](../migrations/) with the code that reads and writes the changed data. Follow [deployment notes](../DEPLOYMENT.md) for runtime setup.

## Change a public guide or page

For an existing guide, start with its [Markdown source](../content/guides/). To add a guide, add its file there, register its path in [`app/content-pages.ts`](../app/content-pages.ts), and create the HTML route next to the [other guide routes](<../app/(public)/guides/>). Use the [existing preview deployment guide](<../app/(public)/guides/preview-deployments/page.tsx>) as a placement example.

The registry drives the [Guides list](<../app/(public)/guides/page.tsx>), [Markdown route](../app/markdown/[...path]/route.ts), [sitemap](../app/sitemap.ts), and [agent index](../app/llms.txt/route.ts). [`app/content.ts`](../app/content.ts) reads the same source for all of them. For a new standalone page outside that registry, trace its HTML, metadata, sitemap and any Markdown entry separately.

Check the rendered page, navigation, and Markdown agreement with the [public pages browser check](../test/search-pages-browser.ts). On macOS it uses Chrome and Playwright Firefox.

```sh
bun run build && node test/search-pages-browser.ts
```

## Change a dashboard feature

For a schedule reminder, find its call site in [`web/app.tsx`](../web/app.tsx) and keep reminder presentation in [`web/schedule-key.tsx`](../web/schedule-key.tsx). Put schedule rules used by the browser and server in [`src/schedule-limits.ts`](../src/schedule-limits.ts) or the domain module that owns the rule. Trace workspace-bound requests through [`web/workspace-api.ts`](../web/workspace-api.ts). Add a view helper next to its only caller and reuse existing UI components.

The [schedule browser check](../test/schedule-browser.ts) uses a local fixture and exercises reminder state in personal and company contexts at phone and desktop widths. Use a production-app check when the change depends on Next.js routing or sign-in.

```sh
node scripts/build-web.mjs && node test/schedule-browser.ts
```

## Change an API or runtime operation

For an agent settings edit, trace the [signed-in dashboard route](../app/api/[...path]/route.ts), [REST route](../app/api/v1/[[...path]]/route.ts), or [MCP route](../app/mcp/route.ts) into [workspace and request handling](../src/customer-requests.ts) and [`hosted-api.ts`](../src/hosted-api.ts). The agent patch uses `agentPatchSchema` from [`domain.ts`](../src/domain.ts). The MCP operation list derives from [`customer-guide.ts`](../src/customer-guide.ts); check the matching input schema in [`customer-inputs.ts`](../src/customer-inputs.ts) and the operation in [`workspace-access.ts`](../src/workspace-access.ts). Use these registrations for new operations as appropriate, and change the contract, handler, and caller in the same PR.

Test the caller whose behavior changed. [`customer.test.ts`](../test/customer.test.ts) checks the published operation permissions and conditional agent edits. Its database-backed cases need a disposable `lux_test_*` database as described in [Contributing](../CONTRIBUTING.md).

```sh
node --test test/customer.test.ts
```

## Add or run a focused check

Keep checks in [`test/`](../test/), named after the behavior they protect. Extend an existing check before adding a file. Add data to [`test/fixtures/`](../test/fixtures/) when a check consumes it. Capture output in `test-results/`; for review evidence, attach it to the PR.

[`package.json`](../package.json) discovers unit files with `test/*.test.ts`, and lists browser and hosted files explicitly. When adding a browser check, update the appropriate existing suite so it runs in normal verification. A direct invocation is useful while iterating. For a Node unit or tooling test, use `node --test` with its path. For a Bun test or a test that depends on the suite harness, pass its file to `node scripts/test-suite.mjs unit`. The PR page selector lives in [`scripts/ci-pages.mjs`](../scripts/ci-pages.mjs); run `node --test test/ci-pages.test.ts` when changing it.

Before submitting, run `bun run check`, `bun run lint`, and the checks that cover the change. To format this guide alone, run `bun fmt --no-script --check docs/ARCHITECTURE.md`.
