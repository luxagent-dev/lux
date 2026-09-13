import { zodToJsonSchema } from "zod-to-json-schema";
import { agentSchema, projectSchema, MODEL } from "./domain.ts";
import { scopes } from "./customer-access.ts";

export const customerGuide = {
  version: 1,
  basePath: "/api/v1",
  model: MODEL,
  authentication:
    "Authorization: Bearer <token>. Create and revoke tokens in the signed-in API tokens dialog. Tokens cannot create tokens or bypass account ownership.",
  scopes,
  openaiKey:
    "Save your own dedicated OpenAI project key with PUT /account/openai-key and {apiKey}. The credentials scope is required. GET returns only configured, validated, updatedAt, and model. Validation checks model access; it does not prove quota remains. Keys stay encrypted on the server. Stop all runs and wait for cleanup before replacing or deleting a key. Hosted runs never use a platform key. OpenAI model charges use your key; Lux worker and time limits still apply. On account deletion, key removal waits for session cleanup.",
  copyAgent:
    "Read GET /agents/{id}, then POST /agents with its assignment fields, a new name, the destination projectId, and intervalMinutes:0. Use a new Idempotency-Key. Send only fields in the agent schema. The destination must belong to your account and provide the selected MCP tools. Its URL, credentials, and project notes apply to the copy. Runs and history are not copied. Review the target scope before enabling a schedule.",
  scheduledAgents:
    "Creating or changing a scheduled agent requires both write and run permissions. This also applies when disabling a schedule or replaying a create request. Manual agents only require write permission.",
  idempotency:
    "POST projects, agents, tests, and agents/{id}/runs require Idempotency-Key (16-100 letters, digits, underscores, hyphens). Reuse the key and body after a lost response. A different body with the same key returns 409.",
  operations: [
    ["GET", "/", "read", "This guide"],
    ["GET", "/account", "read", "Account identity, limits, reserved minutes"],
    [
      "GET",
      "/account/openai-key",
      "read",
      "OpenAI key status; never the saved key",
    ],
    ["PUT", "/account/openai-key", "credentials", "Validate and save {apiKey}"],
    [
      "DELETE",
      "/account/openai-key",
      "credentials",
      "Remove the saved key after run cleanup",
    ],
    [
      "PUT",
      "/account",
      "write",
      "Lower limits: {concurrentRuns,monthlyMinutes}. Ask the operator to raise limits.",
    ],
    ["GET", "/state", "read", "Projects, agents, runs, and findings"],
    ["GET", "/projects", "read", "List projects"],
    ["GET", "/projects/{id}", "read", "Get a project"],
    ["POST", "/projects", "write", "Create using project schema"],
    [
      "DELETE",
      "/projects/{id}",
      "cleanup",
      "Delete after agents and resource cleanup; retain run evidence",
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
    ["GET", "/agents", "read", "List agents"],
    ["GET", "/agents/{id}", "read", "Get an agent"],
    ["POST", "/agents", "write", "Create using agent schema"],
    [
      "PUT",
      "/agents/{id}",
      "write",
      "Replace configuration using agent schema; stop active runs first",
    ],
    [
      "DELETE",
      "/agents/{id}",
      "cleanup",
      "Delete after resource cleanup; retain run evidence",
    ],
    ["POST", "/agents/{id}/runs", "run", "Start one run; body may be empty"],
    [
      "GET",
      "/runs/{id}",
      "read",
      "State, worker, findings, coverage, resources, evidence summaries",
    ],
    [
      "GET",
      "/runs/{id}/export",
      "read",
      "Full recorded evidence; may contain sensitive target data",
    ],
    [
      "POST",
      "/runs/{id}/control",
      "run",
      "{command:pause|resume|stop|message|close,message?}. Close acknowledges unverified cleanup; it does not certify it.",
    ],
    ["GET", "/evidence/{id}", "read", "Read evidence"],
    [
      "POST",
      "/tests",
      "write",
      "Create isolated project and durable record: {name,project:projectSchema}",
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
  schemas: {
    project: zodToJsonSchema(projectSchema),
    agent: zodToJsonSchema(agentSchema),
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
