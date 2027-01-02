# Contributing

## Open your first pull request

1. Find an issue or [open one](https://github.com/luxagent-dev/lux/issues) to report a bug, ask a contribution question, or discuss a larger proposal.
2. [Fork Lux](https://github.com/luxagent-dev/lux/fork), clone your fork, and branch from upstream `dev`:

   ```sh
   git remote add upstream https://github.com/luxagent-dev/lux.git
   git fetch upstream dev
   git switch -c your-change upstream/dev
   ```

3. Keep the change focused, add or update tests for behavior changes, [check the docs](#keeping-docs-current) and run the checks below.
4. Push to your fork and [open a pull request](#pull-requests) against `luxagent-dev/lux:dev`.

A maintainer needs to approve the first waiting CI run from your fork. If **Checks** says the run is awaiting approval, ask in the PR. The Check workflow can automatically approve eligible runs during the 30 days after a maintainer lets a run start. Changes under `.github/` still need manual approval.

Use [private vulnerability reporting](SECURITY.md) for security issues. Keep keys, tokens, environment files, and customer data out of commits and evidence.

## Setup

Install Node.js 24 and [Bun](https://bun.sh) 1.5.0 or later. For `bun run test`, put PostgreSQL 17's `postgres` and `initdb` on your `PATH` so tests can start a temporary database. Some unit tests also launch Playwright's Chromium. These checks need no Lux account or team credentials.

If Git uses a custom hooks directory, keep it and chain `.githooks/pre-push` from its pre-push hook. Then use `bun install --frozen-lockfile --ignore-scripts` for the first step below. The default installer rejects custom hook directories even after chaining.

```sh
bun install --frozen-lockfile
bun run check
bun run lint
bun run format:check
node node_modules/playwright/cli.js install --only-shell chromium
bun run test
```

On macOS, install Google Chrome as well. The repair test uses Chrome, and other tests use Playwright’s Chromium.

On Linux, if Chromium reports missing system libraries, run `node node_modules/playwright/cli.js install-deps chromium` and try again. Installing system packages may require administrator access.

- Run `bun run test:local` for offline infrastructure checks with [Podman](https://podman.io). Start the Podman machine on macOS, or install `passt` on Linux. This suite needs no Clerk or model provider keys.
- To sign in to the full app, use [local setup](README.md#run-the-full-app-locally) with your own Clerk development instance. Use your own provider key for real model runs, which can incur charges. `bun run demo` serves a sample target on port 3200.

For one unit file, use `bun run test:unit test/schedule-form.test.ts`. This uses the normal test harness. Some unit tests skip without a test database.

`bun run test:browser` runs the browser checks. For tests that require `LUX_TEST_DATABASE_URL`, use a disposable PostgreSQL database whose name starts with `lux_test_`.

Add a new browser test to `test:outside` in `package.json`. Releases don't run that list. The workflow "Browser tests outside releases" runs it every day on `dev` and opens an issue when a test fails. After 20 clean runs in a row on one commit, the test can move to `test:browser`. To make them, start the workflow by hand with the test's file and 20 rounds.

## Pull requests

Use [the PR template](.github/pull_request_template.md) for every new PR, including drafts and PRs opened by agents. It has two sections: a plain summary (ELI5) and evidence that the change works. Keep both short and claim only what you verified. When editing, pushing to or reviewing an older PR, keep its original format.

For GitHub CLI, copy the template outside the checkout, fill it in and pass the completed file to `gh pr create`. Use your fork owner and branch for `--head`. For a branch in Lux, use just the branch name.

```sh
body=$(mktemp)
cp .github/pull_request_template.md "$body"
"${EDITOR:-vi}" "$body"
gh pr create --repo luxagent-dev/lux --base dev --head YOUR_LOGIN:your-change --title "Your title" --body-file "$body"
```

- Keep each pull request to one change. Open an issue first for large features.
- Reuse existing modules, validation, and test helpers before adding new ones. `bun run lint` checks the conventions.
- Add or update tests for behavior changes.
- Make new user-facing features available to agents (API and MCP) as well as the dashboard, unless there is a reason not to.
- Never commit keys, tokens, `.env` files, or real customer data.

Dependabot opens grouped weekly updates against `dev` for Bun packages, the release sandbox and GitHub Actions. Maintainers review and merge them.

For pull requests to `dev`, the Check summary shows line coverage for files loaded by the affected Bun tests. Download `coverage/lcov.info` from the `ci-feedback` artifact for per-file results.

### Keeping docs current

Contributors and agents check the diff before opening a PR and again when its scope changes. `bun run lint` checks repository links, headings and command names. Reviewers check the claims.

1. **Direction.** [ROADMAP.md](ROADMAP.md) is the single source for approved product goals. Discuss proposals in an issue first. When maintainers approve a change to a goal, revise that goal in the same PR. Keep implementation steps, progress and open questions in the issue. Shipping part of a goal alone doesn't change the roadmap.
2. **Current behavior.** If a change affects what someone can do, needs to set up or should expect, update the affected instructions and examples in the same PR. Check [README](README.md), [product docs](docs/content/), [guides](content/guides/) and [deployment instructions](DEPLOYMENT.md) as relevant. Check defaults, permissions, costs and limitations against the implementation. Try the affected examples.
3. **Generated files.** Edit the source and regenerate affected tracked output. For documented API changes, update the [contract](#change-an-api-or-runtime-operation) and [API examples](docs/content/api/), run `node scripts/docs-api.ts && bun fmt docs/api.json`, then `node --test test/docs-site.test.ts`. Include the resulting diff. Leave build output out of Git.
4. **Review.** Link any issue the PR closes. Reviewers should ask about docs that look out of date. Leave accurate files alone.
5. **After merge.** The author or maintainer updates linked issues with the merged PR, what landed and what remains. Use `Fixes #123` only for a complete resolution. Close an issue only when its acceptance criteria are met. A merge into `dev` doesn't establish that a change is live.

## License

Lux uses the [PolyForm Noncommercial License 1.0.0](LICENSE). By contributing, you agree that your contribution is licensed under the same terms, and that the project owner may also license it under other terms.

## Review a pull request

Name the commit and base you reviewed. Put the most important finding first and link the line when it helps the author locate the issue. Explain who is affected, what they did, what should happen, what happens instead, and why it matters. Say whether you saw it run or found it by reading the code. Include relevant checks and gaps, and distinguish existing behavior from regressions. The same format applies to human and automated reviews.

For example, from an [earlier review of the Guides page](https://github.com/luxagent-dev/lux/pull/1670#pullrequestreview-6519636569):

> In WebKit’s accessibility tree, the links on Guides appear as a group instead of a list. People who navigate by list can miss that the links belong together. Open Guides and inspect the list’s role. The earlier review observed `group` where it expected `list`.

## Architecture

Use [DESIGN.md](DESIGN.md) for interface changes and [DEPLOYMENT.md](DEPLOYMENT.md) for operating the hosted build.

### Start at the entry point

```text
Public request → app/ page or Markdown route → content/ and public/
Workspace address → app/ identity and page shell → web/ dashboard
Dashboard, REST or MCP request → app/ adapter → src/ policy and domain → storage
Worker process → src/worker.ts → run-scoped API and execution
```

- [`app/`](app/) owns Next.js routing, session entry points, HTTP adapters, and public and account screens. The [workspace route](app/dashboard/[workspace]/[[...path]]/page.tsx) resolves an address and identity through [`open-page.ts`](src/open-page.ts). It hands the opened workspace to [`workspace-page.tsx`](app/workspace-page.tsx), [`workspace.tsx`](app/workspace.tsx), and [`workspace-view.tsx`](app/workspace-view.tsx). The view binds the workspace API client and mounts the dashboard.
- [`web/`](web/) owns the interactive dashboard, its view state, and its API client. [`web/main.tsx`](web/main.tsx) also mounts the dashboard in the local browser test bundle. Browser-safe domain types and pure rules can come from `src/`, as [`schedule-key.tsx`](web/schedule/schedule-key.tsx) does. Keep database, provider credential, and server-only imports behind the API boundary.
- [`src/`](src/) owns authorization, shared validation, stored state, and execution. [`src/worker.ts`](src/worker.ts) starts the worker. Schema changes go in [`migrations/`](migrations/) with the code that reads and writes the changed data. Follow [deployment notes](DEPLOYMENT.md) for runtime setup.

### Change a public guide or page

For an existing guide, start with its [Markdown source](content/guides/). To add a guide, add its file there, register its path in [`app/content-pages.ts`](app/content-pages.ts), and create the HTML route next to the [other guide routes](<app/(public)/guides/>). Use the [existing preview deployment guide](<app/(public)/guides/preview-deployments/page.tsx>) as a placement example.

The registry drives the [Guides list](<app/(public)/guides/page.tsx>), [Markdown route](app/markdown/[...path]/route.ts), [sitemap](app/sitemap.ts), and [agent index](app/llms.txt/route.ts). [`app/content.ts`](app/content.ts) reads the same source for all of them. For a new standalone page outside that registry, trace its HTML, metadata, sitemap and any Markdown entry separately.

Check the rendered page, navigation, and Markdown agreement with the [public pages browser check](test/search-pages-browser.ts). On macOS it uses Chrome and Playwright Firefox.

```sh
bun run build && node test/search-pages-browser.ts
```

### Change a dashboard feature

For lists and detail views, compare your change with the [Runs and Reviews examples and checks](DESIGN.md#runs-and-reviews).

For a schedule reminder, find its call site in [`web/app.tsx`](web/app.tsx) and keep reminder presentation in [`web/schedule/schedule-key.tsx`](web/schedule/schedule-key.tsx). Put schedule rules used by the browser and server in [`src/schedule-limits.ts`](src/schedule-limits.ts) or the domain module that owns the rule. Trace workspace-bound requests through [`web/workspace-api.ts`](web/workspace-api.ts). Add a view helper next to its only caller and reuse existing UI components.

The [schedule browser check](test/schedule-browser.ts) uses a local fixture and exercises reminder state in personal and company contexts at phone and desktop widths. Use a production-app check when the change depends on Next.js routing or sign-in.

```sh
node scripts/build-web.mjs && node test/schedule-browser.ts
```

### Change an API or runtime operation

For an agent settings edit, trace the [signed-in dashboard route](app/api/[...path]/route.ts), [REST route](app/api/v1/[[...path]]/route.ts), or [MCP route](app/mcp/route.ts) into [workspace and request handling](src/customer-requests.ts) and [`hosted-api.ts`](src/hosted-api.ts). The agent patch uses `agentPatchSchema` from [`domain.ts`](src/domain.ts). The MCP operation list derives from [`customer-guide.ts`](src/customer-guide.ts); check the matching input schema in [`customer-inputs.ts`](src/customer-inputs.ts) and the operation in [`workspace-access.ts`](src/workspace-access.ts). Use these registrations for new operations as appropriate, and change the contract, handler, and caller in the same PR.

Test the caller whose behavior changed. [`customer.test.ts`](test/customer.test.ts) checks the published operation permissions and conditional agent edits. Its database-backed cases need a disposable `lux_test_*` database as described under [Setup](#setup).

```sh
node --test test/customer.test.ts
```

### Add or run a focused check

To reproduce a CI failure, find the job in [GitHub workflows](.github/workflows/) and its command in [package scripts](package.json) or [scripts](scripts/).

Keep checks in [`test/`](test/), named after the behavior they protect. Extend an existing check before adding a file. Add data to [`test/fixtures/`](test/fixtures/) when a check consumes it. Capture output in `test-results/`; for review evidence, attach it to the PR.

[`package.json`](package.json) discovers unit files with `test/*.test.ts`, and lists browser and hosted files explicitly. When adding a browser check, update the appropriate existing suite so it runs in normal verification. A direct invocation is useful while iterating. Use `bun run test:unit` with a unit file path to run it under the normal harness, or `node --test` for a Node tooling test. The PR page selector lives in [`scripts/ci-pages.mjs`](scripts/ci-pages.mjs); run `node --test test/ci-pages.test.ts` when changing it.
