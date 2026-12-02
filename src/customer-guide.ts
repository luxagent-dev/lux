import { CLI_IDS } from "./cli-catalog.ts";
import { customerInputSchemas } from "./customer-inputs.ts";
import { attachmentSelectionSchema } from "./finding-report.ts";
import { z } from "zod";
import {
  agentSchema,
  projectSchema,
  setupSchema,
  loginCredentialsSchema,
  MODEL,
  continuationSchema,
} from "./domain.ts";
import { MODELS } from "./models.ts";
import { EXECUTIONS } from "./execution.ts";
import { DEFAULT_TEST } from "./test-defaults.ts";
import { scopes } from "./customer-access.ts";

export const customerGuide = {
  version: 1,
  administration:
    "Platform admins use /admin after signing in with their normal Clerk account. An administrator explicitly grants access by stable Clerk user ID. Log status and search use /operator/logs and /operator/logs/search with an observe-scoped token or OAuth grant. Read /operator/health for stage backlogs and successful reconciliation times. POST /operator/cleanup/acknowledge requires an operator with observe and cleanup scopes, a deleted customer account, closed compute and sessions, and independent confirmation of target cleanup. Reuse the same idempotency key and body after a lost response. The same operator authorization applies to every request.",
  basePath: "/api/v1",
  model: MODEL,
  models: MODELS,
  executions: EXECUTIONS,
  executionSelection:
    'Set execution on an agent to openai_hosted (default) or local_worker. Local execution requires a running local Lux instance with Podman and never falls back to hosted compute. Model and execution are saved with each run and retained on continuation. Web: agent settings. Slack and Discord: configure <agent ID> {"model":"gpt-6-luna","execution":"local_worker"}. CLI: api PATCH /agents/{id} with the model and execution as JSON. API and MCP use the same agent schema. Model usage is billed to the selected model provider.',
  cliSelection: `For hosted runs, set software.clis to selected entries from ${JSON.stringify(CLI_IDS)} and apiCredentials to the saved token names. Example: api PATCH /agents/{id} {"software":{"clis":["${CLI_IDS[0]}"]},"apiCredentials":["GitHub test repo"]}. Lux installs verified binaries under /workspace/lux-cli/bin. gh uses a token placeholder in GH_TOKEN. Stripe supports API request commands through --request-header with a dummy local validation key; login and listen are unsupported. Catalog selection installs tools; it does not restrict the sandbox shell. Custom packages, setup and command restrictions require workspace approval and local execution.`,
  advancedCommands:
    "Web: press Cmd+K/Ctrl+K, then submit an Advanced command. Discord: /lux home for buttons and forms, or mention @Lux with <command>. Slack: mention Lux with <command>. CLI: node scripts/lux.mjs <command>. Commands: models; model <agent name or ID> [model]; default-model [model or reset]; config get|set|unset default-model [model]; launch <URL> [--model model or agent settings as JSON]; run <agent name or ID> [--key alias]; keys; key <agent name or ID> <alias or reset>; default-key <provider> <alias>; api METHOD /path [JSON]. Every public operation below can be invoked in one command; normal permissions and readiness still apply. API/MCP: POST /setup with start:true creates and starts in one operation. Guided flows remain available. Keep credentials out of shared chat.",
  authentication:
    "Connect an agent application with OAuth at /mcp, or use a customer API token. OAuth discovery is at /.well-known/oauth-protected-resource/mcp. For REST OAuth request resource <APP_ORIGIN>/api/v1. Create and revoke manual tokens in the signed-in Lux API tokens dialog. Manage agent connections in Settings > Connect your agent. Target credentials do not authenticate to Lux. Tokens cannot create tokens or bypass account ownership.",
  scopes,
  defaults: { ...DEFAULT_TEST, intervalMinutes: 0 },
  namedProviderKeys:
    'Save named keys with PUT /account/provider-keys and {provider,id,name,apiKey}. The alias id is immutable, lowercase, and scoped to its provider. Omit apiKey to rename. GET lists safe metadata only. PUT /account/provider-key-default with {provider,id} sets that provider’s default. Existing keys use alias default. Agents can set providerKeyId or use null to follow their provider default. POST /agents/{id}/runs and /preflight accept providerKeyId for a one-run override. Resolution is run override, agent setting, then provider default. Admission pins the key ID, name and secret revision; retries, cleanup and continuation cannot switch credentials. Replacement/removal requires that key’s work to finish. A replaced key requires a new run. Defaults never silently substitute a missing key. Commands: keys; key "Checkout tests" acme; default-key anthropic acme; run "Checkout tests" --key acme. Keep secret values out of chat.',
  providerKeys:
    "Choose Gemini 4 Hydrogen to use Google Managed Agents. Save a Google key with PUT /account/provider-keys/google and {apiKey}. Active-run messages are queued until the current interaction stops. Google token limits are checked between model steps and can overshoot by one step. All run controls and evidence endpoints are shared. Google sandbox compute is unbilled during preview. Lux hosts the isolated browser in a temporary Vercel Sandbox, includes its estimated compute in run costs, and deletes it after cleanup.",
  anthropicKeys:
    "Choose Claude Sonnet 5.5 to use Claude Managed Agents. Save a dedicated Anthropic key with PUT /account/provider-keys/anthropic and {apiKey}; GET returns status only. Model, sandbox, and selected tool usage are billed to that provider account. Keys remain encrypted. Adding the first key and revalidating the same key are allowed during runs. Replacing or removing a key requires only that provider’s runs and cleanup to finish. All run controls and evidence endpoints are shared across providers.",
  openaiKey:
    "Save a dedicated OpenAI project key with PUT /account/openai-key and {apiKey}. The credentials scope is required. GET returns only configured, validated, updatedAt, and model. Keys stay encrypted on the server. Only OpenAI runs using this customer key and their cleanup block replacement or deletion. First saves, same-key validation, and runs using other providers do not block it. Model usage and OpenAI-hosted sandboxes are billed to this key. Local workers use Podman without a hosted sandbox charge. Prepaid runs and new credit purchases have been removed. Historical balances and receipts remain readable.",
  outgoingWebhook:
    "Configure one webhook per destination type with PUT /account/webhook. GET /account/webhooks lists safe statuses. DELETE /account/webhook?kind=slack removes only Slack; omitting kind removes all. Lux queues selected suspected reports (finding.suspected), confirmed findings (finding.confirmed), and verified recurrences after a fix (finding.reopened) in the same database transaction as the finding change. Suspected reports have not been independently confirmed. Delivery runs after worker cleanup. Temporary failures retry up to five times. User automation receives X-Lux-Delivery, X-Lux-Event, and X-Lux-Timestamp. X-Lux-Signature is sha256= followed by the hex HMAC-SHA256 of timestamp, a period, and the exact request body. A stable delivery ID lets receivers remove duplicates after an uncertain response. Targets and secrets stay encrypted. Replacing or deleting a destination cancels only its pending deliveries. GET returns status and a safe target label, never a secret or URL query.",
  copyAgent:
    "POST /agents/{id}/copy with optional assignment overrides. The copy retains the saved assignment, model, execution and limits; schedules are disabled unless explicitly supplied. Add start:true to create and queue the copy atomically with run permission. Reuse Idempotency-Key after a lost response. Regression checks must be saved from a finding. Destination projects must belong to your account and support the selected MCP tools.",
  scheduledAgents:
    "Choose intervalMinutes or a five-field cronExpression, not both. Cron uses scheduleTimeZone (IANA name, UTC by default); append x4 to a cron expression or set maxScheduledRuns:4 to stop after four admitted attempts. scheduleStartAt and scheduleEndAt are ISO times. Interval schedules use UTC scheduleWindow.days (0 is Sunday), start and end (HH:MM), and maxRunsPerMonth (1–1000, default 30). Cron schedules also use the monthly cap. Monthly counts reset in a new UTC month; total scheduled counts do not. Failed and stopped attempts count. Manual runs do not use scheduled counts. maxScheduledMinutes and maxScheduledCostCents limit reserved schedule capacity; the cost budget requires a per-run maxCostCents. stopOnFinding stops future scheduled runs after a confirmed finding or suspected issue report. Overlapping and missed times are skipped, never queued for catch-up. notificationEvents selects finding.confirmed, finding.suspected, run.failed, and schedule.completed deliveries to connected destinations. run.thread sends queued, blocked, and final run updates to connected Slack and Discord threads. Slack connections made before run threads need a reconnect. Creating or changing a scheduled agent requires both write and run permissions. A schedule can also be disabled by account or platform allowance. Check scheduleDisabledReason and nextRunAt.",
  idempotency:
    "POST projects, setup, agents, tests, agents/{id}/runs, and findings/{id}/verify-fix, findings/{id}/regression, and findings/{id}/repair require Idempotency-Key (16-100 letters, digits, underscores, hyphens). POST runs/{id}/control also deduplicates requests when this header is supplied. Reuse the key and body after a lost response. A different body with the same key returns 409.",
  continuation:
    "POST /runs/{id}/continue with {requestId: UUID, expectedContinuation: run.continuation?.number or 0, additionalActions:1-1000, additionalMinutes:1-1440, maxCostCents?:1-100000}. maxCostCents is the approved total projected cost limit, including recorded spending, not an additional budget. Omit it to keep the current limit. It cannot decrease and must exceed recorded cost. Reuse the same requestId and exact body after a lost response. The request is atomic and reserves additionalMinutes+10 against account and platform allowances. Only stopped or blocked runs with known cost, confirmed worker, session, and resource cleanup, unexpired evidence, and no uncertain writes can continue. Fixed prepaid budgets cannot continue. Scope, assignment, counters, findings, evidence and recorded spending stay unchanged. The response contains continuation.maxCostCents; GET /runs/{id}/cost returns the effective budgetMicros and budgetKind=projected. Browser identities and target sign-in are fresh. A new request must use the current continuation number. No schedule is enabled.",
  cost: "GET /runs/{id}/cost reports model tokens, sandbox estimates, missing data and maxCostCents. The limit is a projected stop threshold, not a guaranteed spending cap. OpenAI bills model and sandbox usage to your key. Lux reconciles usage and requests cancellation when the threshold or time limit is reached. Delayed usage can exceed the threshold. Provider account/project spending controls remain important. Historical worker and prepaid charges keep their saved terms.",
  repairs:
    "Enable draft fixes with PUT /projects/{id}/repairs. This permits bounded fix runs for new confirmed bugs after source cleanup. The GitHub app needs Contents and Pull requests write permission. No automatic merge is available. Request changes on a Lux PR sends commit-bound feedback to another bounded run; at most three versions are permitted. GET the project repair status for run IDs and PR links.",
  reviewQueue:
    "Connect GitHub in the browser, then GET /reviews for account installations. POST /reviews/repositories with {installationId,page} lists permitted repositories. POST /reviews/search with {installationId,repository,page,number?} returns open PRs and exact-commit visual evidence. The optional number includes that PR when it is outside the selected page. Fetch private media URLs from that feed with the same API token; video GET requests support Range headers. POST /reviews/decision requires the review scope and {installationId,repository,number,sha,action,requestId,feedback?}. Actions are merge, deny, or changes. Reuse the same requestId UUID after an uncertain response. Merges require a ready PR, matching evidence, successful checks, and GitHub branch rules. Required merge queues remain on GitHub.",
  launchDefaults:
    "PUT /account/launch-defaults with optional model, execution, maxMinutes and maxCostCents to replace your personal launch defaults. GET reads them. PATCH changes only supplied fields; model:null clears only the model. Send {} with PUT to reset all fields. The model is your account default model: every new agent that omits model uses it, from the API, MCP, web, Slack or Discord. Without one, new agents use gpt-6.2-sol. execution, maxMinutes and maxCostCents apply only to new agents created with POST /setup start:true. Explicit agent fields win. Existing agents keep their saved settings. Save a key for the model provider before a run starts. Example command: default-model claude-sonnet-5-5.",
  modelSelection:
    'List accepted models with models, set an agent model with model "Checkout tests" claude-sonnet-5-5, and set the account default with default-model claude-sonnet-5-5. default-model reset clears only the model preference. These commands work in web Command, Slack, Discord and the connected CLI. CLI also accepts config get|set|unset default-model [model]. GET /models exposes accepted IDs and estimated rates. PATCH /account/launch-defaults changes only supplied fields; model:null clears the model default. Add applyToExistingAgents:true with a model to update existing agents and return agentModels.updated and agentModels.skipped. Archived agents and closed or expired tests are skipped with reason archived. Model and billing-key edits are allowed during unfinished runs and affect future runs only; existing run snapshots, keys, prices, limits and cleanup remain unchanged. A model change to another provider clears the old billing-key selection unless a new alias is supplied.',
  verification:
    "Findings need meaningful user impact and evidence from the original test. They do not require another paid run. Verification is on demand by default. GET /findings/{id}/verify-fix reviews a focused replay and projected limits; POST with its revision starts it. Completed checks that reproduce the problem expose verificationRunId and verifiedAt. GET/PUT /projects/{id}/verification controls optional automatic checks. Each new reported root gets at most one automatic attempt after opt-in and source cleanup. totalBudgetCents bounds the sum of reserved projected check limits, not actual provider invoices; reservations never reset when settings are toggled. Increase the total explicitly to permit more checks. Existing run cost/time stops apply; delayed provider metering can exceed projected limits.",
  operations: [
    [
      "GET",
      "/projects/{id}/verification",
      "read",
      "Read verification settings, lifetime reservedCents, and remainingCents without starting a check.",
    ],
    [
      "PUT",
      "/projects/{id}/verification",
      "run",
      "Set enabled (false by default), maxCostCents (1–500, default 25) and totalBudgetCents (1–100000, default 100). Applies to new findings after opt-in. No budget reset. Checks use at most 3 minutes and 50 actions within source limits. Projected cost limits can be exceeded by delayed provider metering.",
    ],
    [
      "GET",
      "/models",
      "read",
      "List accepted model IDs, providers and estimated rates",
    ],
    [
      "PATCH",
      "/account/launch-defaults",
      "write",
      "Update supplied launch defaults; model:null clears the default model. With a model, applyToExistingAgents:true also updates existing agents and returns agentModels.updated and agentModels.skipped; archived agents and closed or expired tests are skipped. Existing runs keep their configuration.",
    ],
    [
      "GET",
      "/runs/{id}/files",
      "read",
      "List generated file names, sizes, SHA-256 hashes and evidence IDs. Up to four files of 1 MiB each; downloads follow evidence retention.",
    ],
    [
      "GET",
      "/evidence/{id}/file",
      "read",
      "Download generated file bytes as {id,name,size,sha256,contentBase64}. Files are copied before sandbox cleanup; expired files return 410.",
    ],
    [
      "POST",
      "/operator/cleanup/acknowledge",
      "cleanup",
      "Acknowledge independently confirmed target cleanup for a deleted account. Requires a platform operator with observe and cleanup scopes; compute, sessions and API vault cleanup must already be confirmed. Supply userId, runId, resourceIds, resolveUncertainWrite and confirmation. Returns cleanupComplete and cleanupAccessRetained. No paid session is started.",
    ],
    [
      "GET",
      "/projects/{id}/files",
      "read",
      "List uploaded file names, IDs, sizes and SHA-256 hashes.",
    ],
    [
      "PUT",
      "/projects/{id}/files",
      "write",
      "Upload {fileId:UUID,name,contentBase64}. Maximum 1 MiB per file, 10 per project and 20 per account. Reuse the same ID and body after a lost response. Select up to four IDs in agent.inputFiles. Hosted agents receive them under /workspace/inputs/<id>/<name>.",
    ],
    [
      "DELETE",
      "/projects/{id}/files",
      "cleanup",
      "Remove {fileId} after project runs and cleanup finish.",
    ],
    [
      "GET",
      "/files/{id}",
      "read",
      "Download a private file as {id,name,size,sha256,contentBase64}. Decode base64 to obtain the original bytes.",
    ],
    [
      "GET",
      "/operator/health",
      "observe",
      "Read bounded platform progress, backlog ages and affected run/attempt IDs. Requires a platform operator and observe scope.",
    ],
    [
      "GET",
      "/projects/{id}/api-tokens",
      "read",
      "List saved API token names, approved hosts and environment variable names; never token values.",
    ],
    [
      "PUT",
      "/projects/{id}/api-tokens",
      "credentials",
      "Save or replace {name,value,hosts:[exact API hostname]}. Stop project runs and finish cleanup first. Select names in agent.apiCredentials. Hosted delivery is unavailable until preflight confirms it.",
    ],
    [
      "DELETE",
      "/projects/{id}/api-tokens",
      "credentials",
      "Remove {name} after project runs and cleanup finish.",
    ],
    [
      "GET",
      "/operator/logs",
      "observe",
      "Read platform log access, Axiom console link, collection counters and query limits. Requires a platform operator and observe scope.",
    ],
    [
      "POST",
      "/operator/logs/search",
      "observe",
      "Search platform logs by time, text, runId, requestId, level, service or environment. Maximum 24 hours and 200 events per query; default is 15 minutes. Requires a platform operator and observe scope. Results can be partial. Inspect returned event fields and follow run/evidence IDs using their authorized APIs.",
    ],
    [
      "GET",
      "/account/launch-defaults",
      "read",
      "Read personal defaults for one-command launches",
    ],
    [
      "PUT",
      "/account/launch-defaults",
      "write",
      "Replace personal launch defaults: model, execution, maxMinutes, maxCostCents; {} resets",
    ],
    [
      "GET",
      "/reviews",
      "read",
      "List GitHub installations connected to this Lux account",
    ],
    [
      "POST",
      "/reviews/repositories",
      "read",
      "List repositories in a connected installation",
    ],
    [
      "POST",
      "/reviews/search",
      "read",
      "List PRs with comparison evidence for their current commit",
    ],
    [
      "POST",
      "/reviews/decision",
      "review",
      "Request changes, close, or merge the exact reviewed PR commit",
    ],
    [
      "GET",
      "/projects/{id}/repairs",
      "read",
      "Read draft fix settings, attempts, exact PR commits, and review links.",
    ],
    [
      "PUT",
      "/projects/{id}/repairs",
      "credentials",
      "Enable or disable draft fixes. Body: enabled, optional installationId, maxMinutes (1-20), maxCostCents (1-500). At most three automatic attempts per project per day. Required when enabled: repository (owner/name from the connected GitHub app). Optional: startScript (default dev), buildScript, checkScripts (default [test]), sourcePaths (default [src]).",
    ],
    [
      "POST",
      "/findings/{id}/repair",
      "run",
      "Start a bounded draft fix for a confirmed bug after cleanup. Body: {} for the first attempt; {retry:true} for a closed failed attempt with no uncertain publication; {feedback,sha} to update the same PR. No merge is performed.",
    ],
    [
      "POST",
      "/findings/{id}/regression",
      "write",
      "Save the reproduction steps and expected result as an agent regression check. Body: {}. Returns an agent; use its existing preflight, runs, and DELETE endpoints. Repeated saves return the same test.",
    ],
    ["GET", "/regressions", "read", "List saved regression test agents."],
    [
      "GET",
      "/regressions/{id}",
      "read",
      "Read a saved test and its result history. Passed and failed require new matching evidence and completed cleanup; incomplete work is blocked.",
    ],
    [
      "PUT",
      "/regressions/{id}",
      "write",
      "Set a test name, intervalMinutes, optional maxMinutes/maxCostCents, and maxScheduledRuns. A schedule requires a finite total run limit and run permission. The steps and assertion stay unchanged. Counters are not reset.",
    ],
    [
      "GET",
      "/projects/{id}/login-credentials",
      "read",
      "Return configured status only; never login values",
    ],
    [
      "PUT",
      "/projects/{id}/login-credentials",
      "credentials",
      "Save or replace encrypted {username,password}. Stop project runs and wait for worker cleanup first. Use {{login:username}} and {{login:password}} in browser fill or JSON/form POST fields on an approved target origin. Does not configure a bearer token.",
    ],
    [
      "DELETE",
      "/projects/{id}/login-credentials",
      "credentials",
      "Remove the test login after all project runs and workers stop",
    ],
    [
      "POST",
      "/runs/{id}/continue",
      "run",
      "Continue a stopped run with an explicit new allowance; see continuation.",
    ],
    [
      "GET",
      "/findings/{id}/verify-fix",
      "read",
      "Review the saved check target, limits and revision without starting. POST the revision to reject a changed review; omit it for the existing explicit-start contract.",
    ],
    [
      "POST",
      "/findings/{id}/verify-fix",
      "run",
      "Replay the saved failing procedure with a fresh identity. Body: {}. Requires Idempotency-Key. No new exploration. Missing inputs or unsafe resource writes return an error, not a fixed result.",
    ],
    ["GET", "/", "read", "This guide"],
    [
      "GET",
      "/account/billing",
      "read",
      "Historical prepaid balances and receipts. New purchases and prepaid runs are unavailable.",
    ],
    [
      "GET",
      "/account",
      "read",
      "Account identity, limits, evidence retention days, month, reserved and remaining minutes, active workers. Minutes are not a dollar estimate.",
    ],
    [
      "PUT",
      "/account/evidence-retention",
      "cleanup",
      "Set {days:1-365} after a run ends. Old evidence and stored tool results are removed; finding summaries and run records stay saved. The default is 30 days. A shorter period applies to past runs. A longer period cannot restore removed evidence.",
    ],
    [
      "GET",
      "/account/openai-key",
      "read",
      "OpenAI key status; never the saved key",
    ],
    [
      "GET",
      "/account/costs",
      "read",
      "Account cost estimates, current UTC month, cost alert status, and provider bill records",
    ],
    [
      "GET",
      "/account/cost-alert",
      "read",
      "Monthly estimated cost alert threshold and last alert month",
    ],
    [
      "PUT",
      "/account/cost-alert",
      "write",
      "Set {thresholdCents} to a positive USD cent amount, or null to disable. Estimates include model and worker use for runs started in the UTC month. One alert is sent per month to connected destinations.",
    ],
    [
      "GET",
      "/account/provider-keys/anthropic",
      "read",
      "Anthropic key status; never the saved key",
    ],
    [
      "PUT",
      "/account/provider-keys/anthropic",
      "credentials",
      "Validate and save {apiKey} for Claude Managed Agents",
    ],
    [
      "DELETE",
      "/account/provider-keys/anthropic",
      "credentials",
      "Remove the Anthropic key after runs and cleanup finish",
    ],
    [
      "GET",
      "/account/provider-keys/google",
      "read",
      "Google key status; never the saved key",
    ],
    [
      "PUT",
      "/account/provider-keys/google",
      "credentials",
      "Validate and save {apiKey} for Gemini Managed Agents",
    ],
    [
      "DELETE",
      "/account/provider-keys/google",
      "credentials",
      "Remove the Google key after runs and cleanup finish",
    ],
    [
      "GET",
      "/account/provider-keys",
      "read",
      "List named billing keys and provider defaults; never returns secrets",
    ],
    [
      "PUT",
      "/account/provider-keys",
      "credentials",
      "Save or rename a billing key with {provider,id,name,apiKey?}. Omit apiKey to rename.",
    ],
    [
      "DELETE",
      "/account/provider-keys",
      "credentials",
      "Remove {provider,id} when its runs and cleanup have finished",
    ],
    [
      "PUT",
      "/account/provider-key-default",
      "write",
      "Set the default billing key with {provider,id}; existing runs retain their selected key",
    ],
    ["PUT", "/account/openai-key", "credentials", "Validate and save {apiKey}"],
    [
      "DELETE",
      "/account/openai-key",
      "credentials",
      "Remove the saved key after run cleanup",
    ],
    [
      "GET",
      "/account/webhook",
      "read",
      "Return the first outgoing webhook status for older clients",
    ],
    [
      "GET",
      "/account/webhooks",
      "read",
      "List all outgoing webhook statuses and safe target labels",
    ],
    [
      "PUT",
      "/account/webhook",
      "credentials",
      "Save or replace one destination: user automation {kind,url,secret}, GitHub {kind,repository,token}, Slack {kind,url}, or Discord {kind,url}",
    ],
    [
      "DELETE",
      "/account/webhook",
      "credentials",
      "Stop one destination with ?kind=, or all if kind is omitted",
    ],
    [
      "PUT",
      "/account/webhook/mention",
      "credentials",
      "Set {kind,mentionId} for Slack or Discord; use null for a channel message. The webhook must already be saved.",
    ],
    [
      "PUT",
      "/account",
      "write",
      "Set user limits: {concurrentRuns,monthlyMinutes}, up to the account allowance returned by GET /account. Ask the operator to raise the allowance.",
    ],
    [
      "GET",
      "/state",
      "read",
      "Bounded recent projects, agents, runs and finding summaries, plus account usage. Use POST /history/search for older records.",
    ],
    [
      "POST",
      "/history/search",
      "read",
      "Read a bounded page of projects, agents, runs, or finding summaries. Supply kind, optional projectId, agentId, search or exact name, pageSize up to 100, and nextCursor or previousCursor as cursor to continue. New inserts appear after refreshing the first page.",
    ],
    [
      "GET",
      "/projects",
      "read",
      "Newest 100 projects; use POST /history/search for older projects",
    ],
    ["GET", "/projects/{id}", "read", "Get a project"],
    ["POST", "/projects", "write", "Create using project schema"],
    [
      "POST",
      "/setup",
      "write",
      "Create an agent atomically: {project,agent,start?:boolean,reuseProject?:boolean}. start:true also queues its first run and requires write and run permission. All creation rolls back if admission fails. reuseProject:true uses existing settings for the supplied origin; supply only origin when reusing. Reuse the Idempotency-Key after an uncertain response.",
    ],
    [
      "DELETE",
      "/projects/{id}",
      "cleanup",
      "Delete after agents and resource cleanup; keep run records and apply account evidence retention",
    ],
    [
      "PUT",
      "/projects/{id}/credentials",
      "credentials",
      "Save configured credential: {name,value}",
    ],
    [
      "DELETE",
      "/projects/{id}/credentials",
      "credentials",
      "Remove credential: {name}; stop active runs first",
    ],
    [
      "GET",
      "/agents",
      "read",
      "Newest 100 agents; use POST /history/search for older records",
    ],
    ["GET", "/agents/{id}", "read", "Get an agent and its configuration ETag"],
    [
      "PATCH",
      "/agents/{id}",
      "write",
      "Change only supplied agent settings atomically; preserves other fields. If-Match and Idempotency-Key are supported. Scheduled agents also require run permission.",
    ],
    [
      "POST",
      "/agents/{id}/copy",
      "write",
      "Copy an agent in one operation, with optional assignment overrides and start:true to also queue a run. Schedules are disabled by default. Starting requires run permission. Requires Idempotency-Key.",
    ],
    [
      "POST",
      "/agents/{id}/organization",
      "write",
      "Archive or restore an agent with {action:'archive'|'restore'}, or move it in the saved order with {action:'move',direction:'up'|'down'}. Archive rejects unfinished runs and prevents scheduled or queued starts. Restoring a scheduled agent also requires run permission and computes a fresh future run time. Requires Idempotency-Key. POST /history/search with kind:'agent' accepts agentStatus:'active'|'archived'|'all' and agentSort:'custom'|'newest'|'oldest'|'name'.",
    ],
    ["POST", "/agents", "write", "Create using agent schema"],
    [
      "PUT",
      "/agents/{id}",
      "write",
      "Replace configuration using agent schema. Model and billing-key-only edits apply to future runs and are allowed during unfinished runs; stop active runs before changing other settings. Send the GET configuration ETag in If-Match to reject changed settings, and an optional Idempotency-Key to recover a lost save response.",
    ],
    [
      "DELETE",
      "/agents/{id}",
      "cleanup",
      "Delete after resource cleanup; keep run records and apply account evidence retention",
    ],
    [
      "POST",
      "/agents/{id}/runs",
      "run",
      "Start one run; body may be empty. 201 returns the run. 202 means another agent's unfinished run overlaps this scope: the start waits as agent.queuedStart and begins automatically after that run ends",
    ],
    [
      "DELETE",
      "/agents/{id}/queued-start",
      "run",
      "Cancel a start that is waiting for an overlapping run",
    ],
    [
      "POST",
      "/agents/{id}/preflight",
      "run",
      "Check scope, credentials, target access, conflicts, services, and account allowance without starting a run",
    ],
    [
      "GET",
      "/runs/{id}",
      "read",
      "State, worker expiry, actions used, sessionsStarted, findings, coverage, resources, evidence summaries",
    ],
    [
      "GET",
      "/runs/{id}/cost",
      "read",
      "Run cost estimate, usage, limits, and missing data",
    ],
    [
      "GET",
      "/runs/{id}/export",
      "read",
      "Full recorded evidence; may contain sensitive target data",
    ],
    [
      "GET",
      "/runs/{id}/diagnostics",
      "read",
      "Read run failures, stage timestamps, worker heartbeat, cost estimates, evidence links, and cleanup confirmations",
    ],
    [
      "GET",
      "/runs/{id}/trace",
      "read",
      "Download the saved agent trace as OpenTelemetry OTLP JSON",
    ],
    [
      "POST",
      "/runs/{id}/control",
      "run",
      "{command:pause|resume|stop|message|close,message?}. Close acknowledges unverified cleanup; it does not certify it.",
    ],
    ["GET", "/evidence/{id}", "read", "Read private evidence"],
    [
      "GET",
      "/evidence/{id}/screenshot",
      "read",
      "Read a private JPEG screenshot",
    ],
    [
      "PUT",
      "/findings/{id}/attachments",
      "write",
      "Replace report attachments using the attachmentSelection schema. Select at most 10 records from this finding's run. Review screenshot content before selection.",
    ],
    [
      "GET",
      "/findings/{id}/report",
      "read",
      "Download a finding report with selected attachments only. Network records omit headers, bodies, query strings, and fragments. Full evidence remains private.",
    ],
    [
      "PUT",
      "/findings/{id}/read",
      "write",
      "Mark this finding read for the signed-in user. Idempotent; does not review or resolve the finding. Search results include readAt for the current user.",
    ],
    [
      "GET",
      "/findings/{id}/reproduction",
      "read",
      "Read saved reproduction steps and linked evidence. Includes a private recording URL when one was retained, or screenshot and text evidence otherwise.",
    ],
    [
      "GET",
      "/findings/{id}/recording",
      "read",
      "Play the finding's private recording. Supports byte ranges. Returns 404 without a recording, or 410 after evidence retention expires.",
    ],
    [
      "POST",
      "/findings/search",
      "read",
      "List findings. Set actionableOnly:true for the suggested fix feed: findings with user impact, a concrete suggested fix, and evidence. Set site to a hostname (for example example.com) to include HTTP/HTTPS and www aliases while keeping other subdomains and ports separate. projectId still filters one exact project. Other filters: feedStatus (needs_review or reviewed), search, state, priority, severity, projectId, assigneeId, page, pageSize, includeClosed, unreadOnly, workspaceOwner. unreadOnly filters by the current reader, not another team member. readAt is the current user’s first-read time, independent of workflow state. Pages contain at most 100 findings.",
    ],
    [
      "GET",
      "/findings/workspaces",
      "read",
      "List finding queues that your Lux account owns or can access as a team member.",
    ],
    [
      "POST",
      "/findings/team",
      "read",
      "List the owner and members who can receive an assignment. Body may include workspaceOwner.",
    ],
    [
      "POST",
      "/findings/workflow",
      "read",
      "List queue states for a workspace. Body may include workspaceOwner.",
    ],
    [
      "PUT",
      "/findings/{id}/queue",
      "write",
      "Update queue state, priority, assigneeId, or reason. Invalid and duplicate states need a reason. Fixed needs a successful Lux fix check. Closed findings need a reason to reopen.",
    ],
    [
      "GET",
      "/findings/{id}/queue",
      "read",
      "Read queue priority, state, assignee, workflow, resolution, and change history for one finding.",
    ],
    [
      "GET",
      "/findings/workflow",
      "read",
      "List this workspace's queue states and their open, done, or canceled categories.",
    ],
    [
      "PUT",
      "/findings/workflow",
      "write",
      "Set up to 12 queue states. Keep at least one open and one closed state. Move findings before removing a state.",
    ],
    [
      "GET",
      "/findings/{id}/activity",
      "read",
      "Read the latest 100 state, priority, assignment, and closure changes.",
    ],
    [
      "GET",
      "/findings/notifications",
      "read",
      "Read assignment and queue update notifications for this account.",
    ],
    [
      "POST",
      "/findings/notifications/read",
      "write",
      "Mark up to 100 notifications as read. Body: {ids, workspaceOwner?}.",
    ],
    [
      "POST",
      "/tests",
      "write",
      "Create isolated project and durable record: {name,project:projectSchema}",
    ],
    [
      "PUT",
      "/findings/{id}/group",
      "write",
      "Link a verified observation to an original bug in the same project, or separate it: {duplicateOf:uuid|null,reason}. Evidence is retained; the change is recorded in run activity.",
    ],
    ["GET", "/tests", "read", "List test records"],
    [
      "GET",
      "/tests/{id}",
      "read",
      "Run, worker, and model session IDs; findings, coverage, cleanup, export links",
    ],
    [
      "POST",
      "/tests/{id}/cleanup",
      "cleanup",
      "Repeat until cleanupComplete=true. HTTP 202 means cleanup is not verified; inspect pending or failed resources.",
    ],
  ],
  inputSchemas: Object.fromEntries(
    Object.entries(customerInputSchemas).map(([operation, schema]) => [
      operation,
      z.toJSONSchema(schema, { io: "input" }),
    ]),
  ),
  schemas: {
    loginCredentials: z.toJSONSchema(loginCredentialsSchema, { io: "input" }),
    continuation: z.toJSONSchema(continuationSchema, { io: "input" }),
    attachmentSelection: z.toJSONSchema(attachmentSelectionSchema, {
      io: "input",
    }),
    project: z.toJSONSchema(projectSchema, { io: "input" }),
    agent: z.toJSONSchema(agentSchema, { io: "input" }),
    setup: z.toJSONSchema(setupSchema, { io: "input" }),
  },
  customerTesting: {
    account:
      "Use /sign-up with a separate account and real email verification. The operator must supply an approved test inbox. Administrative account creation does not prove sign-up.",
    limits:
      "Lower the dedicated account to 1 concurrent run and a small monthly minute allowance. Compute allowances are not dollar spending caps. Each test project permits one run, 40 actions, 10 minutes, and no schedules.",
    flow: [
      "Create a test",
      "Create an agent on its project within the limits",
      "Start the agent",
      "Inspect evidence",
      "Request cleanup",
      "Verify cleanupComplete",
      "Export evidence before deleting the agent and project",
    ],
    recovery:
      "Use GET /tests after losing client state. Cron requests cleanup after one hour. Worker deadlines and platform limits still apply. New runs are denied after expiry or a cleanup request.",
    evidence:
      "Keep passed, failed, and untested steps separate. Local tests do not prove cloud operation. Request acceptance does not prove deployment readiness.",
  },
};
