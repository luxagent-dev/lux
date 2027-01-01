import { actsForPerson, workspacePermission } from "./workspace-permissions.ts";
import { policyOperation } from "./workspace-policy.ts";
import { rolePermissions, workspaceRoles } from "./workspace-roles.ts";
import type { WorkspaceRole } from "./workspace-roles.ts";

// How a published operation behaves in a company workspace:
// - "person": it acts for the signed-in person, whichever workspace is open.
// - roles: the workspace roles that may call it while the workspace is open.
// - policy: a workspace policy an administrator can use to narrow those roles.
export type WorkspaceAccess =
  | "person"
  | {
      roles: WorkspaceRole[];
      policy?: "credentials" | "export" | "spending";
    };

const policies = {
  credentialRoles: "credentials",
  exportRoles: "export",
  spendingRoles: "spending",
} as const;

// Derives the access the server enforces for a guide operation such as
// ["GET", "/runs/{id}"]. Path parameters are filled with a sample ID.
export function workspaceAccess(
  method: string,
  guidePath: string,
  prefix: "/api" | "/api/v1" = "/api",
): WorkspaceAccess {
  const path =
    prefix +
    guidePath.replace(/\{\w+\}/g, "00000000-0000-4000-8000-000000000000");
  if (actsForPerson(path)) return "person";
  const roles = workspaceRoles.filter((role) =>
    rolePermissions[role].includes(workspacePermission(method, path, role)),
  );
  const found = new Set(
    roles.map((role) => policyOperation(method, path, role)).filter(Boolean),
  );
  if (found.size > 1)
    throw new Error(`${method} ${path} falls under several policies.`);
  const [policy] = [...found];
  return policy ? { roles, policy: policies[policy] } : { roles };
}

// POST /api/worker/store shouldRedactTraceEmails is for the authorized run
// worker only. It reads the run owner's email policy, with no user role.

// Dashboard-only PUT /api/workspace/profile acts for the signed-in person.
// No workspace role, token, service account or workspace policy may edit it.
// Infrastructure POST /api/release/discord allows no personal or company role.
// It acts for the exact deployment through production release GitHub OIDC;
// no workspace or workspace policy applies.

// GitHub, Linear, Slack and Discord connection starts, setup and callbacks
// use the actor and workspace from the start of the connection:
// administrators only, subject to the credentials policy. GitHub return IDs
// do not grant access to an agent or finding. Connected chat operations use
// the corresponding workspace role and policy below, bounded by chat and
// automation scopes.

// Within the open workspace, setup, quickstart, agent creation and copies,
// agent and regression edits, archiving, restoration, verification defaults, project
// edits and deployment rules also check any named automation identity.
// Only administrators with run permission or that identity's own write/run
// token may configure it. A rename keeps the existing authorization. A new
// regression starts unscheduled with the workspace default. The spending
// policy still applies at dispatch.
//
// The decision for each published operation. `bun run lint` fails when an
// operation is missing here or the server enforces something else, so every
// new operation gets an explicit answer for company workspaces. In a personal
// workspace the person has every permission.
export const workspaceAccessContract: Record<string, WorkspaceAccess> = {
  "POST /connection-requests": { roles: ["admin", "operator"] },
  "GET /connection-requests/{id}": { roles: ["admin", "operator", "viewer"] },
  "GET /workspace/data/deletions": { roles: ["admin"] },
  "POST /workspace/data/deletions": { roles: ["admin"] },
  "GET /workspace/data/deletions/{id}": { roles: ["admin"] },
  "POST /workspace/data/deletions/{id}/retry": { roles: ["admin"] },
  "GET /workspace/data": { roles: ["admin", "operator", "viewer"] },
  "PUT /workspace/data": { roles: ["admin"] },
  "GET /workspace/policy": { roles: ["admin", "operator", "viewer"] },
  "PUT /workspace/policy": { roles: ["admin"] },
  "POST /workspace/sso/revoke-sessions": { roles: ["admin"] },
  "GET /workspace/usage": { roles: ["admin", "billing"] },
  "GET /workspace/usage/projects/{id}": { roles: ["admin", "billing"] },
  "PUT /workspace/usage/projects/{id}": {
    roles: ["admin", "billing"],
    policy: "spending",
  },
  "GET /workspace/billing": { roles: ["admin", "billing"] },
  "PUT /workspace/billing": { roles: ["admin", "billing"] },
  "GET /workspace/billing/invoices": { roles: ["admin", "billing"] },
  "PUT /operator/workspace-billing": { roles: [] },
  "PUT /operator/workspace-allowance": { roles: [] },
  // Only administrators receive the connector token creator.
  "GET /workspace/connectors": { roles: ["admin", "operator", "viewer"] },
  "POST /workspace/connectors": { roles: ["admin"] },
  "PUT /workspace/connectors/{id}": { roles: ["admin"] },
  "POST /workspace/connectors/{id}/rotate": { roles: ["admin"] },
  "DELETE /workspace/connectors/{id}": { roles: ["admin"] },
  "GET /workspace/directory": { roles: ["admin", "operator", "viewer"] },
  "PUT /workspace/directory": { roles: ["admin"] },
  "POST /workspace/directory/sync": { roles: ["admin"] },
  "GET /workspace/sso": { roles: ["admin", "operator", "viewer"] },
  "PUT /workspace/sso": { roles: ["admin"] },
  "PUT /operator/workspace-sso": { roles: [] },
  "POST /operator/workspace-sso/recover": { roles: [] },
  "GET /workspace/audit": { roles: ["admin"] },
  "GET /workspace/audit/export": { roles: ["admin"] },
  "GET /workspace/audit/stream": { roles: ["admin"] },
  "PUT /workspace/audit/stream": { roles: ["admin"] },
  "DELETE /workspace/audit/stream": { roles: ["admin"] },
  "GET /workspace/service-accounts/{id}/tokens": { roles: ["admin"] },
  // Only administrators receive the token summaries and their creators.
  "GET /workspace/service-accounts": { roles: ["admin", "operator", "viewer"] },
  "POST /workspace/service-accounts": { roles: ["admin"] },
  "PATCH /workspace/service-accounts/{id}": { roles: ["admin"] },
  "DELETE /workspace/service-accounts/{id}": { roles: ["admin"] },
  "POST /workspace/service-accounts/{id}/tokens": { roles: ["admin"] },
  "PATCH /workspace/members/{id}": { roles: ["admin"] },
  "GET /workspaces": "person",
  "POST /workspaces": "person",
  "GET /workspace": { roles: ["admin", "operator", "viewer"] },
  "PUT /workspace": { roles: ["admin"] },
  "POST /workspace/invitations": { roles: ["admin"] },
  "POST /workspace/invitations/accept": "person",
  "POST /workspace/invitations/preview": "person",
  "DELETE /workspace/invitations/{id}": { roles: ["admin"] },
  "DELETE /workspace/members/{id}": { roles: ["admin"] },
  "POST /workspace/transfer": { roles: ["admin"] },
  "GET /integrations/linear": { roles: ["admin", "operator", "viewer"] },
  "GET /integrations/linear/teams": { roles: ["admin", "operator", "viewer"] },
  // Issues are searched only to link one, so these take the roles that link.
  "GET /integrations/linear/issues": {
    roles: ["admin", "operator"],
    policy: "export",
  },
  "GET /deployments/github": { roles: ["admin", "operator", "viewer"] },
  "GET /deployments/github/preview-checks": {
    roles: ["admin", "operator", "viewer"],
  },
  "GET /deployments/github/preview-checks/{id}": {
    roles: ["admin", "operator", "viewer"],
  },
  "GET /deployments/github/repositories": {
    roles: ["admin", "operator", "viewer"],
  },
  "GET /repositories/branches": { roles: ["admin", "operator"] },
  "POST /repositories/private": { roles: ["admin"], policy: "credentials" },
  "GET /repositories/private/branches": {
    roles: ["admin"],
    policy: "credentials",
  },
  // Everyone who reads a finding may read the code that Lux quotes in it.
  "GET /findings/{id}/code": { roles: ["admin", "operator", "viewer"] },
  "PUT /deployments/github/rules/{id}": { roles: ["admin", "operator"] },
  "POST /deployments/github/rules": { roles: ["admin", "operator"] },
  "DELETE /deployments/github/installations/{installationId}": {
    roles: ["admin", "operator"],
  },
  "DELETE /integrations/linear": { roles: ["admin", "operator"] },
  "GET /approvals": { roles: ["admin"] },
  "GET /approvals/requests/{id}": { roles: ["admin"] },
  "GET /approvals/requests/{id}/wait": { roles: ["admin"] },
  "DELETE /approvals/grants/{id}": { roles: ["admin"] },
  "GET /tokens": { roles: ["admin"] },
  "POST /tokens": { roles: ["admin"] },
  "DELETE /tokens/{id}": { roles: ["admin"] },
  "GET /connections": { roles: ["admin"] },
  "DELETE /connections/{id}": { roles: ["admin"] },
  "POST /account/webhook/test": { roles: ["admin"], policy: "credentials" },
  "GET /operator/runs": { roles: [] },
  "GET /operator/accounts": { roles: [] },
  "GET /operator/limits": { roles: [] },
  "PUT /operator/limits": { roles: [] },
  "GET /operator/admins": { roles: [] },
  "POST /operator/admins/match": { roles: [] },
  "PUT /operator/admins/{userId}": { roles: [] },
  "DELETE /operator/admins/{userId}": { roles: [] },
  "GET /operator/shared-runs": { roles: [] },
  "GET /operator/shared-runs/{id}": { roles: [] },
  "GET /operator/accounts/{userId}/allowance": { roles: [] },
  "PUT /operator/accounts/{userId}/allowance": { roles: [] },
  "PUT /operator/accounts/{userId}/cost-reconciliation": { roles: [] },
  "DELETE /deployments/github/rules/{id}": { roles: ["admin", "operator"] },
  "POST /quickstart/plan": { roles: ["admin", "operator", "viewer"] },
  // In the open workspace, saving credential values also requires admin and
  // the credentials policy. Approval without values uses the roles below.
  "POST /quickstart/approve": { roles: ["admin", "operator"] },
  "GET /reviews/media": { roles: ["admin", "operator", "viewer"] },
  "GET /issue-access": { roles: ["admin"], policy: "credentials" },
  "PUT /projects/{id}/issue-access": {
    roles: ["admin"],
    policy: "credentials",
  },
  "GET /issue-tracking": { roles: ["admin", "operator", "viewer"] },
  "GET /issue-tracking/destinations": {
    roles: ["admin"],
    policy: "credentials",
  },
  "GET /projects/{id}/issue-tracking": {
    roles: ["admin", "operator", "viewer"],
  },
  "PUT /projects/{id}/issue-tracking": {
    roles: ["admin"],
    policy: "credentials",
  },
  "POST /projects/{id}/issue-preview": {
    roles: ["admin", "operator", "viewer"],
  },
  "POST /projects/{id}/issue": {
    roles: ["admin", "operator"],
    policy: "export",
  },
  "GET /findings/{id}/linear/context": {
    roles: ["admin", "operator", "viewer"],
  },
  "GET /findings/{id}/linear": { roles: ["admin", "operator", "viewer"] },
  "GET /findings/{id}/linear/teams": { roles: ["admin", "operator", "viewer"] },
  "POST /findings/{id}/linear/search": {
    roles: ["admin", "operator"],
    policy: "export",
  },
  "POST /findings/{id}/linear": {
    roles: ["admin", "operator"],
    policy: "export",
  },
  "GET /projects/{id}/linear": { roles: ["admin", "operator", "viewer"] },
  "PUT /projects/{id}/linear": { roles: ["admin"], policy: "credentials" },
  "POST /diagnostics/browser": { roles: ["admin", "operator"] },
  "POST /feedback": { roles: ["admin", "operator"] },
  "GET /agents/{id}/verification-defaults": {
    roles: ["admin", "operator", "viewer"],
  },
  "PUT /agents/{id}/verification-defaults": { roles: ["admin", "operator"] },
  "GET /projects/{id}/verification": { roles: ["admin", "operator", "viewer"] },
  "PUT /projects/{id}/verification": { roles: ["admin", "operator"] },
  "GET /findings/{id}/github-issue": { roles: ["admin", "operator", "viewer"] },
  "POST /findings/{id}/github-issue": {
    roles: ["admin", "operator", "viewer"],
  },
  "POST /findings/views/search": { roles: ["admin", "operator", "viewer"] },
  "PUT /findings/views/{id}": { roles: ["admin", "operator"] },
  "DELETE /findings/views/{id}": { roles: ["admin", "operator"] },
  "GET /models": { roles: ["admin", "operator", "viewer"] },
  // Only workspace admins may review or confirm schedule payment changes.
  "PATCH /account/launch-defaults": { roles: ["admin"] },
  "GET /runs/{id}/files": { roles: ["admin", "operator", "viewer"] },
  "GET /evidence/{id}/file": {
    roles: ["admin", "operator", "viewer"],
    policy: "export",
  },
  "POST /operator/cleanup/acknowledge": { roles: ["admin", "operator"] },
  "GET /projects/{id}/files": { roles: ["admin", "operator", "viewer"] },
  "PUT /projects/{id}/files": { roles: ["admin", "operator"] },
  "DELETE /projects/{id}/files": { roles: ["admin", "operator"] },
  "GET /files/{id}": { roles: ["admin", "operator", "viewer"] },
  "GET /operator/overview": { roles: [] },
  "GET /operator/ci": { roles: [] },
  "GET /operator/benchmarks": { roles: [] },
  "GET /operator/health": { roles: [] },
  "GET /projects/{id}/api-tokens": { roles: ["admin", "operator", "viewer"] },
  "PUT /projects/{id}/api-tokens": { roles: ["admin"], policy: "credentials" },
  "DELETE /projects/{id}/api-tokens": {
    roles: ["admin"],
    policy: "credentials",
  },
  "GET /operator/logs": { roles: [] },
  "POST /operator/logs/search": { roles: [] },
  "GET /account/launch-defaults": { roles: ["admin", "operator", "viewer"] },
  "PUT /account/launch-defaults": { roles: ["admin"] },
  "GET /reviews": { roles: ["admin", "operator", "viewer"] },
  "POST /reviews/repositories": { roles: ["admin", "operator", "viewer"] },
  // Queue, finding context and direct status use the open workspace and its GitHub installation.
  // Comments, commits, checks, merge reasons, reviewers and files follow the workspace publication, including read-only members.
  "POST /reviews/search": { roles: ["admin", "operator", "viewer"] },
  // Merge verification also requires run access. Deferred checks use deployment admission.
  // Comments and approvals use the connected account, just like merge and ready.
  "POST /reviews/decision": { roles: ["admin"] },
  // The open project owns agent restrictions. Editing any of them requires the same credentials policy as changing the repository.
  "GET /projects/{id}/repairs": { roles: ["admin", "operator", "viewer"] },
  "PUT /projects/{id}/repairs": { roles: ["admin"], policy: "credentials" },
  // Publishing from the shared fork also requires export policy, a live
  // allowlisted browser session and personal approval of the checked bytes.
  "POST /findings/{id}/repair": {
    roles: ["admin", "operator"],
    policy: "spending",
  },
  "POST /findings/{id}/regression": { roles: ["admin", "operator"] },
  "GET /regressions": { roles: ["admin", "operator", "viewer"] },
  "GET /regressions/{id}": { roles: ["admin", "operator", "viewer"] },
  "PUT /regressions/{id}": { roles: ["admin", "operator"] },
  "GET /projects/{id}/login-credentials": {
    roles: ["admin", "operator", "viewer"],
  },
  "PUT /projects/{id}/login-credentials": {
    roles: ["admin"],
    policy: "credentials",
  },
  "DELETE /projects/{id}/login-credentials": {
    roles: ["admin"],
    policy: "credentials",
  },
  "GET /runs/{id}/support-access": {
    roles: ["admin", "operator", "viewer"],
  },
  "POST /runs/{id}/support-access": { roles: ["admin"] },
  "DELETE /runs/{id}/support-access": { roles: ["admin"] },
  "POST /runs/{id}/continue": {
    roles: ["admin", "operator"],
    policy: "spending",
  },
  "POST /runs/{id}/budget": {
    roles: ["admin", "operator"],
    policy: "spending",
  },
  "GET /findings/{id}/verify-fix": { roles: ["admin", "operator", "viewer"] },
  "POST /findings/{id}/fix-request": { roles: ["admin", "operator"] },
  "DELETE /findings/{id}/fix-request": { roles: ["admin", "operator"] },
  "POST /findings/{id}/fix-request/check": {
    roles: ["admin", "operator"],
    policy: "spending",
  },
  "POST /findings/{id}/verify-fix": {
    roles: ["admin", "operator"],
    policy: "spending",
  },
  "GET /": { roles: ["admin", "operator", "viewer"] },
  "GET /account/billing": { roles: ["admin", "billing"] },
  "GET /account": { roles: ["admin", "operator", "viewer", "billing"] },
  "PUT /account/evidence-retention": { roles: ["admin"] },
  "GET /account/openai-key": { roles: ["admin"], policy: "credentials" },
  "GET /account/costs": { roles: ["admin", "billing"] },
  "GET /account/cost-alert": { roles: ["admin", "billing"] },
  "PUT /account/cost-alert": { roles: ["admin", "billing"] },
  "GET /account/provider-keys/anthropic": {
    roles: ["admin"],
    policy: "credentials",
  },
  "PUT /account/provider-keys/anthropic": {
    roles: ["admin"],
    policy: "credentials",
  },
  "DELETE /account/provider-keys/anthropic": {
    roles: ["admin"],
    policy: "credentials",
  },
  "GET /account/provider-keys/google": {
    roles: ["admin"],
    policy: "credentials",
  },
  "PUT /account/provider-keys/google": {
    roles: ["admin"],
    policy: "credentials",
  },
  "DELETE /account/provider-keys/google": {
    roles: ["admin"],
    policy: "credentials",
  },
  "GET /account/provider-keys": { roles: ["admin"], policy: "credentials" },
  "PUT /account/provider-keys": { roles: ["admin"], policy: "credentials" },
  "DELETE /account/provider-keys": { roles: ["admin"], policy: "credentials" },
  "PUT /account/provider-key-default": {
    roles: ["admin"],
    policy: "credentials",
  },
  "PUT /account/openai-key": { roles: ["admin"], policy: "credentials" },
  "DELETE /account/openai-key": { roles: ["admin"], policy: "credentials" },
  "GET /account/webhook": { roles: ["admin"], policy: "credentials" },
  "GET /account/webhooks": { roles: ["admin"], policy: "credentials" },
  "PUT /account/webhook": { roles: ["admin"], policy: "credentials" },
  "GET /integrations/jira": { roles: ["admin", "operator", "viewer"] },
  "PUT /integrations/jira": { roles: ["admin"], policy: "credentials" },
  "DELETE /integrations/jira": { roles: ["admin"], policy: "credentials" },
  "GET /findings/{id}/jira": { roles: ["admin", "operator", "viewer"] },
  "POST /findings/{id}/jira": {
    roles: ["admin", "operator"],
    policy: "export",
  },
  "GET /account/webhook/recipients": {
    roles: ["admin"],
    policy: "credentials",
  },
  "POST /account/webhook/recipients": {
    roles: ["admin"],
    policy: "credentials",
  },
  "DELETE /account/webhook/recipients/{id}": {
    roles: ["admin"],
    policy: "credentials",
  },
  "GET /account/webhook/email": { roles: ["admin"], policy: "credentials" },
  "DELETE /account/webhook": { roles: ["admin"], policy: "credentials" },
  "PUT /account/webhook/mention": { roles: ["admin"], policy: "credentials" },
  "PUT /account": { roles: ["admin", "billing"], policy: "spending" },
  // Only signed-in writers receive their own workspace draft key.
  "GET /state": { roles: ["admin", "operator", "viewer", "billing"] },
  "GET /summary": { roles: ["admin", "operator", "viewer"] },
  "POST /history/search": { roles: ["admin", "operator", "viewer"] },
  "GET /projects": { roles: ["admin", "operator", "viewer"] },
  "GET /projects/{id}": { roles: ["admin", "operator", "viewer"] },
  "POST /projects": { roles: ["admin", "operator"] },
  // Checking a setup receipt requires the same open-workspace role as saving,
  // scoped to the original person. No extra workspace policy applies.
  "POST /setup": { roles: ["admin", "operator"] },
  "PATCH /projects/{id}": { roles: ["admin", "operator"] },
  "DELETE /projects/{id}": { roles: ["admin", "operator"] },
  "PUT /projects/{id}/credentials": { roles: ["admin"], policy: "credentials" },
  "DELETE /projects/{id}/credentials": {
    roles: ["admin"],
    policy: "credentials",
  },
  "GET /agents": { roles: ["admin", "operator", "viewer"] },
  "GET /agents/{id}": { roles: ["admin", "operator", "viewer"] },
  "PATCH /agents/{id}": { roles: ["admin", "operator"] },
  "POST /agents/{id}/copy": { roles: ["admin", "operator"] },
  "POST /agents/{id}/organization": { roles: ["admin", "operator"] },
  "POST /agents": { roles: ["admin", "operator"] },
  "PUT /agents/{id}": { roles: ["admin", "operator"] },
  "DELETE /agents/{id}": { roles: ["admin", "operator"] },
  // A run may further restrict automatic drafting, including after queue admission.
  "POST /agents/{id}/runs": {
    roles: ["admin", "operator"],
    policy: "spending",
  },
  "DELETE /agents/{id}/queued-start": { roles: ["admin", "operator"] },
  "GET /agents/{id}/queued-start/wait": {
    roles: ["admin", "operator", "viewer"],
  },
  "POST /agents/{id}/preflight": { roles: ["admin", "operator"] },
  "GET /runs/{id}": { roles: ["admin", "operator", "viewer"] },
  "GET /runs/{id}/wait": { roles: ["admin", "operator", "viewer"] },
  "GET /runs/{id}/cost": { roles: ["admin", "operator", "viewer"] },
  "GET /runs/{id}/export": {
    roles: ["admin", "operator", "viewer"],
    policy: "export",
  },
  "GET /runs/{id}/diagnostics": { roles: ["admin", "operator", "viewer"] },
  "GET /runs/{id}/logs": { roles: ["admin", "operator", "viewer"] },
  "GET /runs/{id}/trace": { roles: ["admin", "operator", "viewer"] },
  "POST /runs/{id}/control": { roles: ["admin", "operator"] },
  "GET /evidence/{id}": { roles: ["admin", "operator", "viewer"] },
  "GET /evidence/{id}/screenshot": { roles: ["admin", "operator", "viewer"] },
  "PUT /findings/{id}/attachments": { roles: ["admin", "operator"] },
  "GET /findings/{id}/report": {
    roles: ["admin", "operator", "viewer"],
    policy: "export",
  },
  "PUT /findings/{id}/read": { roles: ["admin", "operator"] },
  "GET /findings/{id}/reproduction": { roles: ["admin", "operator", "viewer"] },
  "GET /findings/{id}/recording": { roles: ["admin", "operator", "viewer"] },
  // Includes the latest repair state, without GitHub write or run access.
  "POST /findings/search": { roles: ["admin", "operator", "viewer"] },
  "POST /findings/export": {
    roles: ["admin", "operator", "viewer"],
    policy: "export",
  },
  "GET /findings/workspaces": { roles: ["admin", "operator", "viewer"] },
  "POST /findings/team": { roles: ["admin", "operator", "viewer"] },
  "POST /findings/workflow": { roles: ["admin", "operator", "viewer"] },
  "POST /findings/team/invites": { roles: ["admin", "operator"] },
  "POST /findings/team/invites/accept": "person",
  "DELETE /findings/team/invites/{id}": { roles: ["admin", "operator"] },
  "DELETE /findings/team/members/{userId}": { roles: ["admin", "operator"] },
  "POST /findings/team/leave": { roles: ["admin", "operator"] },
  "PUT /findings/{id}/queue": { roles: ["admin", "operator"] },
  "GET /findings/{id}/queue": { roles: ["admin", "operator", "viewer"] },
  "GET /findings/workflow": { roles: ["admin", "operator", "viewer"] },
  "PUT /findings/workflow": { roles: ["admin", "operator"] },
  "GET /findings/{id}/activity": { roles: ["admin", "operator", "viewer"] },
  "GET /findings/notifications": { roles: ["admin", "operator", "viewer"] },
  "POST /findings/notifications/read": { roles: ["admin", "operator"] },
  "POST /tests": { roles: ["admin", "operator"] },
  "PUT /findings/{id}/group": { roles: ["admin", "operator"] },
  "GET /tests": { roles: ["admin", "operator", "viewer"] },
  "GET /tests/{id}": { roles: ["admin", "operator", "viewer"] },
  "POST /tests/{id}/cleanup": { roles: ["admin", "operator"] },
};
