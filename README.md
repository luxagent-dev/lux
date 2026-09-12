# Lux

Create a software test agent with a specific assignment. Run it against a browser screen, HTTP endpoint, or MCP tool. Pause, resume, guide, or stop it. Review confirmed findings with the recorded evidence.

Lux uses **gpt-5.6-luna only** through the OpenAI Agents API. Each run has one explorer. A candidate starts a separate, visible verification session. Agents cannot create subagents.

## Run locally

Use Node.js 24 or later.

```sh
npm ci
npx playwright install chromium
npm run start:local
```

Open **http://127.0.0.1:3100**. Put `OPENAI_API_KEY` in `.env`. That file is ignored by Git. The key needs Agents API read/write and Responses write permissions.

Local mode is a single-operator application. It binds only to loopback and checks Host, Origin, and a per-process request token. Keep this process running for local background and scheduled work. Closing the dashboard does not stop a run.

## Hosted deployment

The default `npm run build` and `npm start` commands build and serve Next.js. Hosted mode uses GitHub login, account-scoped Neon PostgreSQL records, a durable run queue, isolated Fly Machines, and private S3 evidence. It does not use the local SQLite file.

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

Tools store redacted requests, observations, timestamps, and identity-context IDs in SQLite. A candidate must quote an expectation from the assignment or project notes and provide an assertion that fails on observed evidence. The separate verifier must produce a matching failure in a different context. HTTP and browser network evidence can corroborate each other.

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

The worker polls saved API state; it does not require a public webhook endpoint. SQLite stores assignments, immutable run snapshots, coverage, evidence, findings, cleanup, and call results under `data/`. This directory is private and ignored by Git. Evidence exports contain product data; handle them accordingly.

## Check the implementation

```sh
npm run check
npm test
npm run build
npm run build:local
npm run test:browser
npm run test:live
```

The live check uses the `.env` key and incurs Luna API usage. It tests only an isolated local fixture: one known login defect and one correct rejection. It saves redacted results under `test-results/` and removes its OpenAI sessions. Other tests require no API key.

For manual evaluation, run `npm run demo` and add `http://127.0.0.1:3200` as a local project. Its login endpoint deliberately returns the wrong HTTP status for invalid credentials.

## Implementation

Strict TypeScript on Node.js, the official OpenAI and MCP SDKs, and Playwright. Next.js reuses the native HTML dashboard and existing test engine. PostgreSQL owns hosted run state and admission; each Fly worker has only run-scoped access. S3 stores evidence bodies. Local mode retains its separate SQLite store and loopback server. The SQLite recovery descriptions above refer to local mode; see the deployment guide for hosted limits and recovery.

Official API references: [sessions](https://developers.openai.com/api/docs/guides/agents-api/sessions), [function tools](https://developers.openai.com/api/docs/guides/agents-api/tools/functions), and [Luna](https://developers.openai.com/api/docs/models/gpt-5.6-luna).
