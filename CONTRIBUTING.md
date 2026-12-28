# Contributing

## Open your first pull request

1. Find an issue or [open one](https://github.com/luxagent-dev/lux/issues) to report a bug, ask a contribution question, or discuss a larger proposal.
2. [Fork Lux](https://github.com/luxagent-dev/lux/fork), clone your fork, and branch from upstream `dev`:

   ```sh
   git remote add upstream https://github.com/luxagent-dev/lux.git
   git fetch upstream dev
   git switch -c your-change upstream/dev
   ```

3. Keep the change focused, add or update tests for behavior changes, and run the checks below.
4. Push to your fork and open a pull request against `luxagent-dev/lux:dev`. Link the issue if there is one. Use `Fixes #123` if the PR resolves that issue.

A maintainer needs to approve the first waiting CI run from your fork. If **Checks** says the run is awaiting approval, ask in the PR. The Check workflow can automatically approve eligible runs during the 30 days after a maintainer lets a run start. Changes under `.github/` still need manual approval.

Use [private vulnerability reporting](SECURITY.md) for security issues. Keep keys, tokens, environment files, and customer data out of commits and evidence.

## Run the checks

Install Node.js 24 and [Bun](https://bun.sh) 1.5.0 or later. These commands need no Lux account or team credentials:

```sh
bun install --frozen-lockfile
bun run check
bun run lint
bun run format:check
bun run test
```

- Run `bun run test:browser` for browser changes. For database tests, set `LUX_TEST_DATABASE_URL` to a disposable PostgreSQL database whose name starts with `lux_test_`. Some unit tests skip without it.
- Run `bun run test:local` for offline infrastructure checks with [Podman](https://podman.io). Start the Podman machine on macOS, or install `passt` on Linux. This suite needs no Clerk or model provider keys.
- To sign in to the full app, use [local setup](README.md#run-the-full-app-locally) with your own Clerk development instance. Use your own provider key for real model runs, which can incur charges. `bun run demo` serves a sample target on port 3200.

If installation finds an existing custom Git hook directory, keep it and chain `.githooks/pre-push` from its pre-push hook.

## Write the pull request

Use a sentence-case title of 12 words or fewer that names the behavior. In **ELI5**, explain who is affected, what they experience, and why it matters. Put changed API responses, defaults, and stored data on individual **Behavior change:** lines. Include relevant evidence and keep routine passing checks in CI.

Reuse existing modules and test helpers. Make new user-facing features available through the dashboard, API, and MCP unless there is a reason to limit a surface. Follow the [repository rules](AGENTS.md) for personal and company workspaces and [design](DESIGN.md) for interface changes. The [repository map](docs/README.md) points to the code and checks for common changes.

## Review a pull request

Name the commit and base you reviewed. Put the most important finding first and link the line when it helps the author locate the issue. Explain who is affected, what they did, what should happen, what happens instead, and why it matters. Say whether you saw it run or found it by reading the code. Include relevant checks and gaps, and distinguish existing behavior from regressions. The same format applies to human and automated reviews.

For example, from an [earlier review of the Guides page](https://github.com/luxagent-dev/lux/pull/1670#pullrequestreview-6519636569):

> In WebKit’s accessibility tree, the links on Guides appear as a group instead of a list. People who navigate by list can miss that the links belong together. Open Guides and inspect the list’s role. The earlier review observed `group` where it expected `list`.

## License

Lux uses the [PolyForm Noncommercial License 1.0.0](LICENSE). By contributing, you agree that your contribution is licensed under the same terms, and that the project owner may also license it under other terms.
