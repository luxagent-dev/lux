# Lux

Lux is an autonomous agent that finds and fixes bugs in your codebase.

Start an investigation of a public GitHub repository or set a schedule. Lux can read the code even if nobody has pushed a change or opened a pull request. Each finding shows the relevant lines, explains the cause and suggests a fix.

Lux can also test running web apps, HTTP APIs, MCP tools and CLIs. You can use the dashboard, REST API, MCP server, Slack, Discord or command line.

[Investigate a repository](#investigate-a-repository) · [Roadmap](ROADMAP.md) · [Contribute](CONTRIBUTING.md) · [Find your way around the code](CONTRIBUTING.md#architecture)

## Features

- **Scoped app tests.** Set an assignment, role, allowed methods and paths, and limits on cost, time and findings.
- **Multiple model providers.** Buy Lux credits to run Claude models, or save your own provider key.
- **Hosted or local execution.** Repository investigations need a hosted sandbox. App tests can also run on a local Podman worker.
- **Running app checks.** A separate session tries to reproduce a reported failure. See [Evidence and confirmation](#evidence-and-confirmation).
- **Findings inbox.** Triage, grouping of repeat reports, history search, fix checks, and saved regression tests.
- **Schedules.** Interval or cron schedules with time zones, run caps, budget caps, and stop-on-finding.
- **Credentials and files.** Saved API tokens are delivered through host-restricted vaults. `{{login:*}}` placeholders supply login details. You can attach input files to an agent.
- **Pinned CLI tools.** Sandboxes can install checksum-verified `gh`, `stripe`, and `jq`.
- **Issue tracking.** [Choose one tracker per project](docs/content/findings.mdx#choose-a-tracker-for-a-project). Create or link Linear issues, create Jira issues, open GitHub drafts or keep findings in Lux. [MCP clients](docs/content/mcp.mdx#work-with-issues) need approval for each create or link request.
- **Integrations.** Signed webhooks, Slack, Discord and GitHub checks on pull request previews and deployments.
- **Draft fixes.** Lux can open a draft PR with a fix and a regression check for a confirmed bug in a project's GitHub repository. See [Draft fixes](#draft-fixes).

## Quick start: standalone CLI

Standalone runs test a running app without a Lux account, database or server. Use an installed [Codex CLI](https://github.com/openai/codex) signed in with your account, an `OPENAI_API_KEY` or a local model. Repository investigations need a Lux server.

```sh
bun install
bun run lux run https://your-app.example --instructions "Invalid logins must return HTTP 401."
bun run lux report .lux/runs/<run-id>
```

Run `bun run lux` with no arguments to see the options. Reports stay in the output directory.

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

1. For a running app, add a project with its application origin and expected behavior.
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

In **Findings**, enter a public GitHub address such as `https://github.com/owner/repository`, or choose a repository through **Choose repositories on GitHub** if available. Through the API or MCP, use the address as the project's `origin`.

Review the branch, cost and time limits, then choose **Start investigation** or **Schedule investigation**. Connecting GitHub alone doesn't start a run. Pay for a single run or a schedule with Lux credits or your own key.

Lux reads the latest commit on the selected branch without installing or running the code. It checks each quote against that commit and drops findings whose quotes don't match. The steps to reproduce are for you to try. A suggested fix is separate from a [tested draft pull request](#draft-fixes).

You don't tell Lux what to look for. Each run reads how the code is laid out, starts with the parts where a bug would do the most harm, and saves what it covered. The next run on that branch starts with the rest. Later runs also get the bugs that are already known, so they can link a repeat to the first report.

Anyone can write in a public repository, so these runs receive no saved login, API token, input file, MCP connection or software. They need the hosted sandbox. Private repositories are not supported: the list shows them, and Lux says so when you choose one.

To check bugs in a running copy of the app too, open the agent and choose **Running app**. A new investigation can then test that app. It reads the code first.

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

Lux can open a draft pull request that fixes a confirmed bug. Choose a project under **Settings** → **Automatic fixes**.

1. Connect the Lux GitHub app with Contents and Pull requests write access. Lux reopens **Automatic fixes** with your saved settings.
2. Choose the repository. It must be public. Fixes branch from its default branch.
3. Choose automatic drafts or manual requests. You can limit automatic drafts by severity, new or returning bugs, daily attempts and projected spending. **Fix preferences** and **Run now** can narrow those rules for one agent or run.
4. In **Code and checks**, tell Lux how to run the app.
   - **Start script**: the `package.json` script that serves the app on the `PORT` environment variable (default `dev`).
   - **Build script**: optional; runs before each start.
   - **Check scripts**: scripts that must pass after the fix (default `test`).
   - **Source folders**: folders the fix may change (default `src`).

Fixes always run in your model provider's hosted sandbox, never on a local worker, and without the project's saved credentials, API tokens, test logins or input files. That's because they run the repository's own install, build and test scripts. The repository needs a committed `package-lock.json`, `npm-shrinkwrap.json` or `pnpm-lock.yaml`, and Playwright as a dev dependency. Lux first writes `scripts/lux-regression.mts`, a browser check that must fail before the fix and pass after it. The draft PR pairs before and after screenshots or recordings with the results of the regression and project checks. Open **Review fix** on the finding to compare the evidence. Marking a draft ready and confirming a merge are separate actions. A merge can start one paid verification run for the published revision. Only a successful check marks the finding fixed.

## Hosted deployment

See [DEPLOYMENT.md](DEPLOYMENT.md). Installing or building Lux creates no cloud resources.

## Development

See [contributor setup and checks](CONTRIBUTING.md#setup). To run one unit test file through the normal test harness, use `bun run test:unit test/schedule-form.test.ts`. Report security issues as described in [SECURITY.md](SECURITY.md).

## License

Lux is licensed under the [PolyForm Noncommercial License 1.0.0](LICENSE). You may use, modify, and share it for any noncommercial purpose. Commercial use requires a separate license from the author.
