# Changelog

## 0.1.0 (unreleased)

First public release.

- Agents that find bugs in web apps, HTTP APIs, MCP servers, and CLIs, and can read a public GitHub repository first.
- OpenAI, Anthropic, and Google managed agents, with hosted or local Podman execution.
- Verified findings with recorded evidence, a triage inbox, fix checks, and regression tests.
- Investigations of public GitHub repositories, without a running app or a pull request.
- Schedules, saved API tokens through vaults, login placeholders, and input files.
- REST API, MCP server, Slack and Discord bots, and the standalone `lux` CLI.
- Draft-fix PRs for the bugs they find, configured per project with any public GitHub repository.

### Upgrading a self-hosted server

On a self-hosted server with email set up, invited people enter a code sent to their address when they create a password account.

Without email, only the server owner's own invitations can create new password accounts. People can still join through single sign-on. Existing accounts keep their access.

Lux limits how many codes it emails to one address, for one inviter and for one company.

Stop the old version before you start the new one. Migration 093 briefly locks the accounts table. If you go back to the old version, keep sign-up closed until you upgrade again.
