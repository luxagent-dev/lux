# Lux

Lux is an autonomous software engineer that finds and fixes bugs in your codebase.

Give it a public GitHub repository. Lux reads the code, on a schedule or when you ask, and reports each bug with the lines that are wrong, the root cause, and a suggested fix. It does not run the code. If the software is also running somewhere, Lux can check bugs there: in a web app, HTTP API, MCP server, or CLI.

You can drive Lux from the web dashboard, the REST API, its MCP server, Slack, Discord, or the command line.

## Features

- **Repository investigations.** Point an agent at a public GitHub repository and it reads the code for bugs, with no running app or pull request. See [Investigate a repository](#investigate-a-repository).
- **Runs without a pull request.** Start a run yourself, or set an interval or cron schedule with time zones, run caps, budget caps, and stop-on-finding.
- **Your limits.** Set limits on cost, time, and findings for each run.
- **Multiple model providers.** OpenAI (default `gpt-6.2-sol`), Anthropic Claude, and Google Gemini managed agents. Buy Lux credits to run Claude models, or save your own provider key.
- **Hosted or local execution.** Runs use a provider-hosted sandbox by default. A local Podman worker is also available.
- **Checked findings.** In code, Lux checks that the lines a finding quotes are in the repository. In a running app, a finding needs an assertion that fails on observed evidence. A second agent can then check the bug again.
- **Findings inbox.** Triage, grouping of repeat reports, history search, fix checks, and saved regression tests.
- **Credentials and files.** Saved API tokens are delivered through host-restricted vaults. `{{login:*}}` placeholders supply login details. You can attach input files to an agent.
- **Pinned CLI tools.** Sandboxes can install checksum-verified `gh`, `stripe`, and `jq`.
- **Integrations.** Signed webhooks, Slack, Discord, Linear, and GitHub (preview checks on pull requests, and review of draft fixes).
- **Running apps.** Lux can also test a web app, HTTP API, MCP server, or CLI. It can read the app's code first. See [Test a running app](#test-a-running-app).
- **Draft fixes.** Lux can open a draft PR with a fix and a regression check for a bug it found. The repository must be public and hold a web app. See [Draft fixes](#draft-fixes).

## Quick start: standalone CLI

The `lux` CLI needs no account, database, or server. It uses an installed [Codex CLI](https://github.com/openai/codex) signed in with your account or an `OPENAI_API_KEY`. It can also use a local model.

```sh
bun install
bun run lux run https://your-app.example --instructions "Invalid logins must return HTTP 401."
bun run lux report .lux/runs/<run-id>
```

Options include `--methods GET,HEAD`, `--allow-local`, `--max-minutes`, `--max-cost-cents`, `--max-findings`, `--max-actions`, `--model`, and `--local-provider ollama|lmstudio`. Run `bun run lux` with no arguments to see them all. Reports stay in the output directory.

## Run the full app locally

Local mode runs the production Next.js app, PostgreSQL, S3-compatible storage, and the run worker, with the services in Podman.

**Requirements:** Node.js 24+, [Bun](https://bun.sh) 1.5.0+, and [Podman](https://podman.io). On macOS, start the Podman machine. On Linux, also install `passt`.

1. Install dependencies:

   ```sh
   bun install
   ```

2. Create a [Clerk](https://clerk.com) **development** instance for `localhost`. Put its keys in `.env.local`, which Git ignores:

   ```sh
   NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY=pk_test_...
   CLERK_SECRET_KEY=sk_test_...
   CLERK_WEBHOOK_SIGNING_SECRET=whsec_...
   ```

3. Start Lux and open **http://localhost:3100**:

   ```sh
   bun run start:local
   ```

4. Sign in. Save your OpenAI, Anthropic, or Google key in account settings. Real runs incur model costs on that account.

Ctrl-C stops the app and its containers. `bun run local:stop` cleans up after an interrupted session. `bun run local:help` covers webhook relays, Podman connections, and backups. Lux generates database, storage, and encryption secrets in `.lux-local/config.json`. Back that file up together with the Podman volumes.

To test an app on your own computer, use its normal `localhost` URL and allow local network access in its project.

## Investigate a repository

Choose **Connect GitHub**, or enter the address of a public repository, such as `https://github.com/owner/repository`. Then set the branch, the cost and time limits, and whether to start now or on a schedule. Without a branch, Lux reads the default one. Lux credits pay for runs you start yourself. Scheduled runs need your own OpenAI, Anthropic, or Google key. Through the API or MCP, use the repository's address as a project's `origin`.

When a run starts, Lux saves the newest commit of the branch, and the agent reads that commit. It does not install or run the code. Every finding quotes the lines that are wrong. Lux reads those lines from GitHub at the same commit and leaves out a finding when they are not there. The finding shows the code, the root cause, steps to reproduce and a suggested fix.

You don't tell Lux what to look for. Each run reads how the code is laid out, starts with the parts where a bug would do the most harm, and saves what it covered. The next run on that branch starts with the rest. Later runs also get the bugs that are already known, so they can link a repeat to the first report.

Anyone can write in a public repository, so these runs receive no saved login, API token, input file, MCP connection or software. They need the hosted sandbox. Private repositories are not supported: the list shows them, and Lux says so when you choose one.

To check bugs in a running copy of the app too, open the agent and choose **Running app**. A new investigation can then test that app. It reads the code first.

## Test a running app

1. Add a project with its application origin and expected behavior.
2. Create an agent with an assignment and limits.
3. Start it. Open the run to review coverage, activity, findings, and evidence.

Example expectations:

> Invalid credentials must return HTTP 401. A customer can only read their own records.

### Let Lux read the code

If the app's code is in a public GitHub repository, open that repository's agent, choose **Running app**, and add the app's address. Through the API or MCP, set `sourceRepository` on the app's project:

```sh
node scripts/lux.mjs api PATCH /projects/<project-id> '{"sourceRepository":"owner/repository"}'
```

Lux reads the default branch and lists what could go wrong. It then tries each suspect in the running app, and reports the ones that fail there. Only hosted runs read the code, not local workers or the `lux` command line tool.

### Restrict paths

An agent can use every path and method on the project's origin unless you add rules. Rules are enforced only by the `lux` command line tool and local workers. The hosted sandbox rejects an agent that has them.

```text
GET /login test
POST /api/login test session
GET /api/session support
POST /api/accounts support
GET,DELETE /api/accounts/* support
```

Paths are exact unless they end with `*`. Rules cover methods and paths, not query values.

- `test` allows exploration and findings.
- `support` allows setup and verification, but cannot be the main surface for a finding.
- `session` marks a write that only changes login state.

Scripts, styles, and images can load without a rule. With `strictBrowserScope` on, they need one too, such as `GET /_next/static/* support`. When a missing rule blocks a journey, the run reports it rather than widening the scope.

## Evidence and confirmation

This section is about running apps. For code, see [Investigate a repository](#investigate-a-repository).

A candidate finding must quote an expectation from the assignment or project notes. It must also include an assertion that fails on observed evidence. A second agent can then try to reproduce the bug in a different context. New projects do this once for each new finding, within a check budget. Expected validation errors, tool failures, and blocked requests do not count as bug evidence.

"Confirmed" means the evidence check passed. It is not a proof of correctness. The model still judges whether an expectation and procedure are appropriate, and cases with undefined expectations stay unresolved.

## Test data

Agents create accounts and records only through the product itself. By default they use disposable data and clean up what they create. If an account exists only for testing, set the project's `testAccount` to `dedicated` so agents keep the data for later runs.

With `requireCleanup` on, Lux blocks a write until the agent has registered how to delete the record, then checks that the record is gone. A deletion that fails or can't be confirmed stays visible and is not retried blindly. Like path rules, this needs the `lux` command line tool or a local worker.

## API, MCP, and chat

- **REST API** at `/api/v1`. Create a scoped API token in settings. `node scripts/lux.mjs` is a small client: `launch`, `agents`, `findings`, `run`, `status`, `pause`, `resume`, `stop`, `message`, `api`.
- **MCP server** at `/mcp` (Streamable HTTP, OAuth). Lux exposes every API operation as a `lux_*` tool, filtered by the token's scopes.
- **Slack and Discord.** Start and control runs from chat. Run threads and finding cards are included. See `.env.example` for app setup.

## Draft fixes

Lux can open a draft pull request that fixes a bug it found, in an app or in its code. Lux checks the fix in a browser, so the repository must hold a web app. Set this up per project under **Automatic fixes**:

1. Connect the Lux GitHub app with Contents and Pull requests write access.
2. Choose the repository. It must be public. Fixes branch from its default branch.
3. Tell Lux how to run the app:
   - **Start script**: the `package.json` script that serves the app on the `PORT` environment variable (default `dev`).
   - **Build script**: optional; runs before each start.
   - **Check scripts**: scripts that must pass after the fix (default `test`).
   - **Source folders**: folders the fix may change (default `src`).

Fixes always run in your model provider's hosted sandbox, never on a local worker, and without the project's saved credentials, API tokens, test logins or input files. That's because they run the repository's own install, build and test scripts. The repository needs a committed `package-lock.json` or `pnpm-lock.yaml`, and Playwright as a dev dependency. Lux first writes `scripts/lux-regression.mts`, a browser check that must fail before the fix and pass after it. It then opens a draft PR with before and after recordings. Lux never merges.

## Hosted deployment

See [DEPLOYMENT.md](DEPLOYMENT.md). Installing or building Lux creates no cloud resources.

## Development

```sh
bun run check          # typecheck (needs Bun 1.5.0+)
bun run lint
bun run test           # unit tests
bun run test:browser   # browser checks
bun run test:local     # offline local infrastructure checks
bun run demo           # a sample target with a deliberate login bug on :3200
```

`bun run test:live` runs paid model checks and needs `LUX_LOCAL_API_TOKEN` in `.env.local`. The other tests need no API key.

See [CONTRIBUTING.md](CONTRIBUTING.md) before you open a pull request. Report security issues as described in [SECURITY.md](SECURITY.md).

## License

Lux is source-available under the [PolyForm Noncommercial License 1.0.0](LICENSE). You may use, modify, and share it for any noncommercial purpose. Commercial use requires a separate license from the author.
