# Lux

Lux runs software test agents with a specific assignment against a web app, HTTP API, MCP tool, or CLI. Each agent stays inside the scope and limits you set. A bug counts only after a separate verification session reproduces it. Every confirmed finding comes with its recorded evidence: requests, screenshots, recordings, and reproduction steps.

You can drive Lux from the web dashboard, the REST API, its MCP server, Slack, Discord, or the command line.

## Features

- **Scoped agents.** Set an assignment, role, method/path scope, stop rule, and limits on cost, time, actions, and findings.
- **Multiple model providers.** OpenAI (default `gpt-6.2-sol`), Anthropic Claude, and Google Gemini managed agents. Usage is billed to your own provider key.
- **Hosted or local execution.** Runs use a provider-hosted sandbox by default. A local Podman worker is also available.
- **Verified findings.** A finding must quote an expectation and include an assertion that fails on observed evidence. An independent session must then reproduce the failure.
- **Repository investigations.** Point an agent at a public GitHub repository and it reads the code for bugs, with no running app or pull request. See [Investigate a repository](#investigate-a-repository).
- **Findings inbox.** Triage, grouping of repeat reports, history search, fix checks, and saved regression tests.
- **Schedules.** Interval or cron schedules with time zones, run caps, budget caps, and stop-on-finding.
- **Credentials and files.** Saved API tokens are delivered through host-restricted vaults. `{{login:*}}` placeholders supply login details. You can attach input files to an agent.
- **Pinned CLI tools.** Sandboxes can install checksum-verified `gh`, `stripe`, and `jq`.
- **Integrations.** Signed webhooks, Slack, Discord, Linear, and GitHub (PR visual review and deployment status).
- **Draft fixes.** Lux can open a draft PR with a fix and a regression check for a confirmed bug in a project's GitHub repository. See [Draft fixes](#draft-fixes).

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

## Create an agent

1. Add a project with its application origin and expected behavior.
2. Create an agent with an assignment, role, scope, stop rule, and limits.
3. Start it. Open the run to review coverage, activity, findings, evidence, and cleanup.

Example expectations:

> Invalid credentials must return HTTP 401. A customer can only read their own records.

Example scope:

```text
GET /login test
POST /api/login test session
GET /api/session support
POST /api/accounts support
GET,DELETE /api/accounts/* support
```

Paths are exact unless they end with `*`. Scope covers methods and paths, not query values.

- `test` allows exploration and findings.
- `support` allows setup and verification, but cannot be the main surface for a finding.
- `session` marks a write that only changes login state. Any other write needs a registered cleanup operation.

Every browser request needs a matching scope rule, including scripts, styles, and images. Add asset paths as support rules, such as `GET /_next/static/* support`. Requests to other origins, popups, downloads, service workers, and WebSockets are blocked. When a missing rule blocks a journey, the run reports it rather than widening the scope.

## Investigate a repository

Choose **Connect GitHub**, or enter the address of a public repository, such as `https://github.com/owner/repository`. Then set the branch, the cost and time limits, and whether to start now or on a schedule. Without a branch, Lux reads the default one. Through the API or MCP, use the repository's address as a project's `origin`.

When a run starts, Lux saves the newest commit of the branch, and the agent reads that commit. It does not install or run the code, unless you turn on [the repository's own tests](#test-bugs-with-the-repositorys-own-tests). Every finding quotes the lines that are wrong. Lux reads those lines from GitHub at the same commit and leaves out a finding when they are not there. The finding shows the code, the root cause, steps to reproduce and a suggested fix.

You don't tell Lux what to look for. Each run reads how the code is laid out, starts with the parts where a bug would do the most harm, and saves what it covered. The next run on that branch starts with the rest. Later runs also get the bugs that are already known, so they can link a repeat to the first report.

Anyone can write in a public repository, so these runs receive no saved login, API token, input file, MCP connection or software. They need the hosted sandbox. Private repositories are not supported: the list shows them, and Lux says so when you choose one.

To check bugs in a running copy of the app too, open the agent and choose **Running app**. A new investigation can then test that app. It reads the code first.

### Test bugs with the repository's own tests

Turn on **Run this repository's tests** on an agent's page. It is off by default, applies to the whole project, and only admins of a company workspace can change it. It is unavailable until your server's operator lists a model provider for it. See [DEPLOYMENT.md](DEPLOYMENT.md#run-repository-tests).

When a second agent then checks a finding, it also writes one new test and runs it on the unchanged code. The test must fail three times, with the message that belongs to this bug. The finding shows the test, its output, and one of these results:

- A test reproduced this bug.
- A test didn't reproduce this bug.
- Lux couldn't test this bug, with the reason.

Whether that test passes with a fix is a separate result. If a check runs again later, it uses the same test on the newest code.

How the code runs:

- It runs only in your model provider's hosted sandbox, as its own user, without saved credentials.
- Tests can't reach the network, only `localhost` in the sandbox. Packages come only from the npm registry, and their install scripts don't run.
- The repository needs a `package-lock.json`, `npm-shrinkwrap.json` or `pnpm-lock.yaml`, and tests for Vitest, Jest, Mocha, AVA or Node.js.
- Installing can take up to 5 minutes, and the new test up to 2.

The agent controls the sandbox and reports the result, so treat it as strong evidence, not proof.

## Evidence and confirmation

This section is about running apps. For code, see [Investigate a repository](#investigate-a-repository).

A candidate finding must quote an expectation from the assignment or project notes. It must also include an assertion that fails on observed evidence. A separate verifier must produce a matching failure in a different context. Expected validation errors, tool failures, and blocked requests do not count as bug evidence.

"Confirmed" means the evidence check passed. It is not a proof of correctness. The model still judges whether an expectation and procedure are appropriate, and cases with undefined expectations stay unresolved.

## Cleanup

Agents create accounts and records only through scoped product operations. Lux makes no hidden database writes. Each resource write needs a registered delete operation and an independent check that the resource is gone. Cleanup runs after completion, cancellation, or a limit. A deletion that fails or can't be confirmed stays visible and is not retried blindly.

## API, MCP, and chat

- **REST API** at `/api/v1`. Create a scoped API token in settings. `node scripts/lux.mjs` is a small client: `launch`, `agents`, `findings`, `run`, `status`, `pause`, `resume`, `stop`, `message`, `api`.
- **MCP server** at `/mcp` (Streamable HTTP, OAuth). Lux exposes every API operation as a `lux_*` tool, filtered by the token's scopes.
- **Slack and Discord.** Start and control runs from chat. Run threads and finding cards are included. See `.env.example` for app setup.

## Draft fixes

Lux can open a draft pull request that fixes a confirmed bug. Set this up per project under **Automatic fixes**:

1. Connect the Lux GitHub app with Contents and Pull requests write access.
2. Choose the repository. It must be public. Fixes branch from its default branch.
3. Tell Lux how to run the app:
   - **Start script**: the `package.json` script that serves the app on the `PORT` environment variable (default `dev`).
   - **Build script**: optional; runs before each start.
   - **Check scripts**: scripts that must pass after the fix (default `test`).
   - **Source folders**: folders the fix may change (default `src`).

Fixes always run in your model provider's hosted sandbox, never on a local worker, and without the project's saved credentials, API tokens, test logins or input files. That's because they run the repository's own install, build and test scripts. The repository needs a committed `package-lock.json` or `pnpm-lock.yaml`, and Playwright as a dev dependency. Lux first writes `scripts/lux-regression.mts`, a browser check that must fail before the fix and pass after it. It then opens a draft PR with before and after recordings. Lux never merges.

For a repository project, Lux uses [the repository's own tests](#test-bugs-with-the-repositorys-own-tests) instead of a browser. Lux only starts a fix after a test reproduced the bug. That test must fail without the fix and pass with it, and the check scripts must pass. The draft PR has the fix and the test, and says what each result means. A fix can't change the test, other tests, mocks, setup files, configuration, `package.json` or the lockfile. When it needs such a change, the finding and the PR say so.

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

Lux is licensed under the [PolyForm Noncommercial License 1.0.0](LICENSE). You may use, modify, and share it for any noncommercial purpose. Commercial use requires a separate license from the author.
