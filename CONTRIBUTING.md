# Contributing

Thanks for your interest in Lux. Bug reports, fixes, and focused improvements are welcome.

## Setup

You need Node.js 24+, [Bun](https://bun.sh) 1.5.0+, and, for the full local app, [Podman](https://podman.io). See the [README](README.md#run-the-full-app-locally).

```sh
bun install
bun run check
bun run lint
bun run format:check
bun run test
```

`bun run test:browser` runs the browser checks. Tests that need a database read `LUX_TEST_DATABASE_URL`. That database's name must start with `lux_test_`.

## Workspace changes

Support personal and company workspaces equally. Record the scope, roles and policy for each API operation in `src/workspace-access.ts`. Choose the narrowest roles that fit. Keep company controls out of personal screens and apply company checks whenever an operation acts in a company workspace.

For UI changes, follow [DESIGN.md](DESIGN.md) and test at phone and desktop widths in a personal workspace and as a non-admin company member.

## CI and recovery

Keep every CI workflow, job and platform target runnable on GitHub and Gavin's Mac mini. For CI changes, verify both hosts or name the host you could not test.

Use [the Mac mini backup commands](scripts/mini-backup.mjs) on `gavinmini-1` when GitHub CI is down. Push to the mini while GitHub is down and sync when it returns. Gavin's standing approval for a backup merge applies when GitHub billing is the only CI failure and the mini check passes.

## Pull requests

- Keep each pull request to one change. Open an issue first for large features.
- Reuse existing modules, validation, and test helpers before adding new ones. `bun run lint` checks the conventions.
- Add or update tests for behavior changes.
- Make new user-facing features available to agents (API and MCP) as well as the dashboard, unless there is a reason not to.
- Never commit keys, tokens, `.env` files, or real customer data.
- Read the `pr-description` skill if available.
- Title the behavior in sentence case and at most 12 words. Open with what a user or operator sees.
- Skip boilerplate headings and lists of commands, passing checks, or unrelated failures.
- Mark each change to an API response, default, or stored data with **Behavior change:**. Keep measured comparisons with their units and conditions.

## License

Lux uses the [PolyForm Noncommercial License 1.0.0](LICENSE). By contributing, you agree that your contribution is licensed under the same terms, and that the project owner may also license it under other terms.
