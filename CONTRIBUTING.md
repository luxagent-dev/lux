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

## Pull requests

- Keep each pull request to one change. Open an issue first for large features.
- Reuse existing modules, validation, and test helpers before adding new ones. `bun run lint` checks the conventions.
- Add or update tests for behavior changes.
- Update the docs, guides, and `llms.txt` text that your change affects in the same pull request.
- Make new user-facing features available to agents (API and MCP) as well as the dashboard, unless there is a reason not to.
- Never commit keys, tokens, `.env` files, or real customer data.

## License

Lux uses the [PolyForm Noncommercial License 1.0.0](LICENSE). By contributing, you agree that your contribution is licensed under the same terms, and that the project owner may also license it under other terms.
