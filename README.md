# Lux

Create a software test agent with a specific assignment. Run it against a browser screen, HTTP endpoint, or MCP tool. Pause, resume, guide, or stop it. Review confirmed findings with the recorded evidence.

Each agent runs on a model you choose from one of three managed-agent providers:

| Provider  | Models                                                                | Runs through          | Key                                    |
| --------- | --------------------------------------------------------------------- | --------------------- | -------------------------------------- |
| OpenAI    | `gpt-6.2-sol` (default), `gpt-6.1-sol`, `gpt-6.1-terra`, `gpt-6-luna` | OpenAI Agents API     | Your OpenAI key, or prepaid Lux credit |
| Anthropic | `claude-sonnet-5-5`                                                   | Claude Managed Agents | Your Anthropic key                     |
| Google    | `gemini-4-hydrogen`                                                   | Google Managed Agents | Your Google (Gemini) key               |

Each run saves its model and a price snapshot, and continuations keep them. Preflight checks provider access before a run starts. Pause, resume, guidance, stop, cleanup, findings, and evidence work the same way for every provider.

Each run has one explorer. A candidate starts a separate, visible verification session. Agents cannot create subagents.

### Provider keys

Save an Anthropic or Google key in account settings, or with `PUT /account/provider-keys/anthropic` or `PUT /account/provider-keys/google` and `{"apiKey": "..."}`. Lux validates the key before saving it, stores it encrypted, and only ever returns its status. A key cannot be changed or removed while that provider has unfinished runs or cleanup. Model, sandbox, and tool usage are billed to the provider account that owns the key.

Provider differences to know:

- **Google:** messages sent during an active run are queued until the current interaction stops. Token limits are checked between model steps, so a run can overshoot by one step. Lux hosts the agent's browser in a temporary, isolated Vercel Sandbox, includes its estimated compute in run cost, and deletes it after cleanup. Google's own sandbox compute is unbilled during its preview.
- **Anthropic:** each run gets its own Claude Managed Agents environment, which Lux deletes during cleanup.

## Run locally

Local Lux runs the production Next.js app, PostgreSQL, encrypted S3-compatible storage, and the production worker in Podman.

1. Install Node.js 24 or later, Bun, and Podman. On macOS, start your Podman machine. On Linux, also install `passt`.
2. Create `.env.local` with Clerk **development** keys. Production keys are rejected. The file is ignored by Git.

   ```sh
   NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY=pk_test_...
   CLERK_SECRET_KEY=sk_test_...
   CLERK_WEBHOOK_SIGNING_SECRET=whsec_...
   ```

3. Install and start:

   ```sh
   bun install
   bun run start:local
   ```

4. Open **http://localhost:3100** and sign in. Save your own OpenAI, Anthropic, or Google key in account settings. Real agent runs incur model costs.

Run `bun run local:help` for the Clerk webhook relay, Podman connection, and other settings. The control server binds only to loopback. For a target on this computer, use its normal localhost URL and allow local network access in its project.

Keep `start:local` running for background and scheduled work. Closing the dashboard does not stop a run. Ctrl-C stops the app and its containers; `bun run local:stop` also stops containers after an interrupted session. Records and keys stay in `.lux-local/config.json` and the named Podman volumes, so back up all three together. Older SQLite data files are left untouched and are not imported.

## Hosted deployment

The default `bun run build` and `bun run start` commands build and serve Next.js. Hosted mode uses Clerk sign-in, account-scoped Neon PostgreSQL records, a durable run queue, isolated Fly Machines, and private S3 evidence.

Follow [DEPLOYMENT.md](DEPLOYMENT.md) for service setup, credentials, limits, recovery, and live acceptance checks. Installation and build commands do not create cloud resources.

## Create an agent

1. Add a project with its application origin and expected behavior. For a local target, explicitly enable local network access.
2. Create an agent. Set its assignment, role, scope, stop rule, and limits.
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

Paths are exact unless they end with `*`. Scope covers methods and paths, not query values. `test` allows exploration and findings. `support` allows setup and verification but cannot be the primary finding surface. `session` permits a write that only changes login/session state. Other writes require registered resource cleanup. Use that designation only for actual session operations.

Every browser request requires a matching scope rule, including scripts, styles, images, fonts, and media. Add asset directories as explicit support rules, such as `GET /assets/* support` or `GET /_next/static/* support`. Other origins, browser popups, downloads, service workers, and WebSockets are blocked. Missing asset or login-provider access can block a journey; the run reports the missing scope rather than silently expanding it.

Agents with overlapping test paths or MCP tools and the same role cannot run together on the same application origin. Different roles may test the same boundary with separate browser and HTTP identities. Scope edits apply to future runs; stop unfinished work before editing an assignment.

## Evidence and confirmation

Tools store redacted requests, observations, timestamps, and identity-context IDs in PostgreSQL, with evidence bodies in S3 storage. A candidate must quote an expectation from the assignment or project notes and provide an assertion that fails on observed evidence. The separate verifier must produce a matching failure in a different context. HTTP and browser network evidence can corroborate each other.

The model still judges whether the expectation and procedure are appropriate. A confirmed label means the configured evidence gate passed, not a mathematical guarantee. Undefined expectations and unsafe reproductions remain unresolved. The current gate supports status, visible body, and URL assertions. It does not certify every possible usability or security defect.

Expected validation, tool failures, blocked requests, and unsupported operations are not valid bug evidence. Exact matching fingerprints link repeated findings to the original. Semantically similar reports with different assertions may still need manual review.

Find-one mode stops after the first confirmed bug. Coverage mode requires all recorded rows to be terminal, no unresolved findings, and two discovery passes with fresh evidence. A run limit ends with remaining coverage visible; it does not establish complete coverage. The coverage inventory itself is agent-generated and is not a formal proof that every product path was discovered.

## Accounts, credentials, and cleanup

Agents create accounts through scoped product operations. There are no hidden database writes. A resource write requires a registered delete operation and an independent GET that returns 404 or 410 when the record is absent. HTTP creation can use `{{response.id}}` in its cleanup URLs. Browser or MCP creation needs a known disposable identifier and cleanup registered first.

Use `{{secret:password}}` in agent input to generate a private password. The executor resolves it and redacts it from evidence. An optional project API credential names a `.env` variable such as `LUX_TARGET_API_TOKEN`; the executor sends its value as a bearer token only to the project origin. Never paste keys into assignments. Browser and HTTP cookies are kept within a run identity and are not returned to the model. Private values and cookies are held in memory, not persisted as reusable credentials.

Cleanup runs after completion, cancellation, or a run limit. It verifies absence independently. A failed or uncertain deletion is not automatically repeated. Remaining resources stay visible. If absence checks require lost authentication after a restart, cleanup needs operator attention. The record must not be interpreted as removed until verification succeeds.

## MCP connections

Add a Streamable HTTP MCP connection in the project editor:

```json
[
  {
    "name": "observability",
    "url": "https://example.com/mcp",
    "credentialEnv": "LUX_TARGET_MCP_TOKEN",
    "tools": ["search_logs"],
    "readOnlyTools": ["search_logs"]
  }
]
```

Then scope an agent to `observability/search_logs`. The permitted tool list comes from your configuration, not untrusted server annotations. MCP writes also need registered HTTP cleanup. OAuth setup, stdio transports, MCP-native cleanup, and email-provider onboarding are not built in. A test inbox can be supplied through a scoped MCP connection.

## Run controls and recovery

- Pause blocks new test actions and cancels model work. The current request can settle before pause completes.
- Resume keeps the remaining time allowance and the saved agent session.
- Stop blocks exploration, cancels model work, and performs registered cleanup.
- An unknown external write result blocks further testing. Inspect evidence and stop the run; no blind retry occurs.
- Tool results are saved by session and call ID. A repeated pending call returns its saved result. A crash between execution and result storage requires review.
- A worker restart pauses active runs. Browser and HTTP identities reset. Inspect state before resuming. A database lease prevents two workers from executing the same run.
- Session creation uses a recorded attempt ID. If its response is lost, Stop searches the provider for that attempt before cancellation.

The worker polls saved API state; it does not require a public webhook endpoint. PostgreSQL stores assignments, immutable run snapshots, coverage, findings, cleanup, and call results; evidence bodies are stored in S3. Evidence exports contain product data; handle them accordingly.

## Check the implementation

```sh
bun run check
bun run test
bun run build
bun run build:local
bun run test:browser
bun run test:local
bun run test:live
```

`test:local` runs the offline local infrastructure checks and needs no Clerk or model keys. `test:live` runs two bounded, paid model checks through the local API while `start:local` is running. Set `LUX_LOCAL_API_TOKEN` in `.env.local` first, with read, write, run, and cleanup scopes. It tests only an isolated local fixture: one known login defect and one correct rejection. It runs and verifies cleanup when it finishes. Other tests require no API key. Hosted test suites also need `LUX_TEST_DATABASE_URL`; see [DEPLOYMENT.md](DEPLOYMENT.md).

Paid Anthropic and Google acceptance checks are separate and never run by default. `node test/live-managed-provider.ts anthropic` (or `google`) needs `ANTHROPIC_API_KEY` or `GEMINI_API_KEY`, a disposable `LUX_TEST_DATABASE_URL`, a temporary HTTPS tunnel in `LUX_TEST_PUBLIC_ORIGIN`, and an explicit spending cap of at most $1 in `LUX_LIVE_ALLOWANCE_CENTS`.

For manual evaluation, run `bun run demo` and add `http://127.0.0.1:3200` as a local project. Its login endpoint deliberately returns the wrong HTTP status for invalid credentials.

## Implementation

Strict TypeScript on Node.js, the official OpenAI, Anthropic, and MCP SDKs, a Google Managed Agents client, Vercel Sandbox for hosted Google browsers, and Playwright. Next.js reuses the native HTML dashboard and existing test engine. PostgreSQL owns hosted run state and admission; each Fly worker has only run-scoped access. S3 stores evidence bodies. Local mode runs the same app, database, storage, and worker in Podman on a loopback address. See the deployment guide for hosted limits and recovery.

Official API references: OpenAI [sessions](https://developers.openai.com/api/docs/guides/agents-api/sessions) and [function tools](https://developers.openai.com/api/docs/guides/agents-api/tools/functions); pricing for [OpenAI models](https://developers.openai.com/api/docs/models/gpt-6.2-sol), [Anthropic](https://platform.claude.com/docs/en/about-claude/pricing), and [Google](https://aistudio.google.com/docs/pricing).
