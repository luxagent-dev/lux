import { runLogQuery } from "./run-log-inputs.ts";
import {
  operatorChangeSchema,
  operatorMatchSchema,
  operatorRemovalSchema,
} from "./operator-inputs.ts";
import { feedbackSchema } from "./feedback-inputs.ts";
import {
  ciRunsQuery,
  operatorAccountsQuery,
  operatorRunsQuery,
  overviewQuery,
} from "./operational-log-inputs.ts";
import {
  billingBindingInput,
  billingProfileUpdateInput,
  projectLimitsUpdateInput,
  projectUsageQuery,
  invoicesQuery,
} from "./workspace-billing-inputs.ts";
import { workspaceAllowanceInput } from "./workspace-billing-inputs.ts";
import { platformLimitChangeSchema } from "./platform-limit-inputs.ts";
import { connectorInput } from "./connector-inputs.ts";
import {
  runDataDeletionInput,
  runDataRetryInput,
} from "./workspace-data-inputs.ts";
import { workspaceDataUpdateInput } from "./workspace-data-inputs.ts";
import { workspacePolicyUpdateInput } from "./workspace-policy-inputs.ts";
import {
  directoryInput,
  directorySyncInput,
} from "./workspace-directory-inputs.ts";
import {
  workspaceSsoInput,
  ssoSessionRevocationInput,
  ssoBindingInput,
  ssoRecoveryInput,
} from "./workspace-sso-inputs.ts";
import { auditQuery, auditStreamInput } from "./workspace-audit-inputs.ts";
import {
  serviceAccountInput,
  serviceTokenInput,
} from "./service-account-inputs.ts";
import {
  workspaceInput,
  workspaceInvitationInput,
  workspaceAcceptInput,
  workspaceTransferInput,
  workspaceRoleInput,
} from "./workspace-inputs.ts";
import {
  issueAccessInput,
  issuePreviewInput,
  issueActionInput,
  issueSettingsInput,
  tracker,
} from "./issue-inputs.ts";
import { jiraConnectionSchema, jiraIssueInputSchema } from "./jira.ts";
import { findingExportQuerySchema } from "./finding-export.ts";
import {
  linearFindingInputSchema,
  linearSearchSchema,
  linearProjectSchema,
} from "./linear-inputs.ts";
import {
  verificationMinutesSchema,
  agentVerificationDefaultSchema,
} from "./verification-settings.ts";
import { verificationSettingsSchema } from "./verification-settings.ts";
import { agentOrganizationSchema } from "./agent-organization.ts";
import { privateRepositorySchema } from "./private-repository-inputs.ts";
import {
  githubIssueInputSchema,
  repositoryBranchesSchema,
} from "./github-issue-inputs.ts";
import {
  supportAccessSchema,
  supportReadQuery,
} from "./support-access-inputs.ts";
import { runBudgetSchema } from "./run-budget-inputs.ts";
import {
  findingViewInputSchema,
  findingViewWorkspaceSchema,
} from "./finding-view-inputs.ts";
import {
  savedProviderKeySchema,
  providerKeyChoiceSchema,
} from "./provider-key-inputs.ts";
import { uploadSchema, deleteFileSchema } from "./project-files.ts";
import { cleanupAcknowledgementSchema } from "./deleted-account-recovery-inputs.ts";
import {
  apiCredentialSchema,
  apiCredentialDeleteSchema,
} from "./api-credentials.ts";
import { historyQuerySchema } from "./workspace-history.ts";
import { connectionRequestInput } from "./device-connection-inputs.ts";
import { logSearchSchema } from "./operational-log-inputs.ts";
import { browserDiagnosticSchema } from "./browser-diagnostic-inputs.ts";
import {
  launchDefaultsSchema,
  launchDefaultsPatchSchema,
} from "./launch-defaults.ts";
import {
  reviewDecisionSchema,
  reviewSearchSchema,
  reviewRepositoriesSchema,
} from "./review-inputs.ts";
import { repairRequestSchema, repairSettingsSchema } from "./repair-plan.ts";
import { regressionSettingsSchema } from "./regression-tests.ts";
import { groupingSchema } from "./finding-inputs.ts";
import * as z from "zod";
import {
  agentSchema,
  agentPatchSchema,
  agentCopySchema,
  runStartSchema,
  projectPatchSchema,
  projectSchema,
  setupSchema,
  loginUpdateSchema,
  continuationSchema,
  evidenceRetentionSchema,
} from "./domain.ts";
import { attachmentSelectionSchema } from "./finding-report.ts";
import {
  allowanceSchema,
  allowanceChangeSchema,
  costReconciliationSchema,
} from "./account-allowances.ts";
import { tokenSchema } from "./customer-access.ts";
import {
  deploymentRuleSchema,
  previewChecksQuerySchema,
} from "./deployment-inputs.ts";
import { quickstartInput } from "./quickstart-inputs.ts";
import { agentDraftSchema } from "./domain.ts";
import { reviewRepositorySchema } from "./review-inputs.ts";
import { workspaceSummaryQuerySchema } from "./workspace-summary.ts";
import {
  findingTeamInviteSchema,
  findingTeamInviteAcceptSchema,
} from "./finding-team-inputs.ts";
import {
  webhookInputSchema,
  webhookMentionSchema,
} from "./outgoing-webhook.ts";
import { alertRecipientSchema } from "./alert-recipients.ts";
import {
  findingQueueQuerySchema,
  findingQueueUpdateSchema,
  workflowSchema,
} from "./finding-queue.ts";

export const accountLimitsSchema = allowanceSchema;
export const findingReadSchema = z.object({}).strict();
export const customerTestSchema = z
  .object({ name: z.string().trim().min(1).max(100), project: projectSchema })
  .strict();
export const credentialSchema = z
  .object({ name: z.string(), value: z.string().min(1).max(12000) })
  .strict();
export const credentialNameSchema = z
  .object({ name: z.string().min(1).max(100) })
  .strict();
export const openAIKeySchema = z
  .object({ apiKey: z.string().trim().max(512) })
  .strict();
export const runControlSchema = z
  .object({
    command: z.enum(["pause", "resume", "stop", "message", "close"]),
    message: z.string().max(10000).optional(),
  })
  .strict();
export const verifyFixInputSchema = z
  .object({
    maxMinutes: verificationMinutesSchema.optional(),
    revision: z
      .string()
      .regex(/^[a-f0-9]{24}$/)
      .optional(),
  })
  .strict();
const empty = z.object({}).strict();
export const quickstartApprovalSchema = z
  .object({
    project: projectSchema,
    agent: agentDraftSchema,
    credentials: z.array(credentialSchema).max(3),
  })
  .strict();
export const deploymentRuleChangeSchema = z
  .object({ enabled: z.boolean() })
  .strict();
const workspaceQuery = z
  .object({ workspaceOwner: z.string().max(200).optional() })
  .strict();
const webhookKindQuery = z
  .object({
    kind: z
      .enum(["automation", "github", "slack", "discord", "email"])
      .optional(),
  })
  .strict();
// Query values for operations whose handlers read the URL. MCP tools take them
// as JSON and send them as query strings; each route still parses its own URL.
// after: activity and evidence saved at or after this time; see
// run-detail-updates.ts. view=results: only what the run found.
export const runDetailQuery = z
  .object({
    after: z.iso.datetime().optional(),
    view: z.literal("results").optional(),
  })
  .strict()
  .refine(({ after, view }) => !after || !view, {
    message: "Use after without view.",
  });
export const queuedStartWaitQuery = z
  .object({
    requestedAt: z.iso
      .datetime()
      .describe("requestedAt from the 202 response that queued this start."),
  })
  .strict();
export const customerQuerySchemas: Record<string, z.ZodObject> = {
  "GET /runs/{id}": runDetailQuery,
  "GET /runs/{id}/logs": runLogQuery,
  "GET /agents/{id}/queued-start/wait": queuedStartWaitQuery,
  "GET /workspace/usage": projectUsageQuery,
  "GET /operator/overview": overviewQuery,
  "GET /operator/ci": ciRunsQuery,
  "GET /operator/runs": operatorRunsQuery,
  "GET /operator/accounts": operatorAccountsQuery,
  "GET /operator/shared-runs/{id}": supportReadQuery,
  "GET /workspace/billing/invoices": invoicesQuery,
  "GET /workspace/audit": auditQuery,
  "GET /workspace/audit/export": auditQuery,
  "GET /findings/{id}/verify-fix": z
    .object({ maxMinutes: verificationMinutesSchema.optional() })
    .strict(),
  "PUT /findings/workflow": workspaceQuery,
  "GET /findings/workflow": workspaceQuery,
  "GET /findings/{id}/queue": workspaceQuery,
  "POST /findings/team/leave": workspaceQuery,
  "POST /findings/team/invites": workspaceQuery,
  "DELETE /findings/team/invites/{id}": workspaceQuery,
  "DELETE /findings/team/members/{userId}": workspaceQuery,
  "DELETE /account/webhook": webhookKindQuery,
  "POST /account/webhook/test": webhookKindQuery,
  "GET /summary": workspaceSummaryQuerySchema,
  "GET /issue-tracking/destinations": z.object({ tracker }).strict(),
  "GET /integrations/linear/issues": z
    .object({ query: z.string().max(200).optional() })
    .strict(),
  "GET /deployments/github/preview-checks": previewChecksQuerySchema,
  "GET /deployments/github/repositories": z
    .object({
      installationId: z.number().int().positive().safe(),
      page: z.number().int().min(1).max(100).optional(),
    })
    .strict(),
  "GET /repositories/branches": repositoryBranchesSchema,
  "GET /repositories/private/branches": privateRepositorySchema,
  "GET /reviews/media": reviewRepositorySchema
    .extend({
      sha: z.string().regex(/^[a-f0-9]{40}$/),
      src: z.string().max(2000),
    })
    .strict(),
};
export const customerInputSchemas: Record<string, z.ZodType> = {
  "POST /repositories/private": privateRepositorySchema,
  "POST /workspace/data/deletions": runDataDeletionInput,
  "POST /workspace/data/deletions/{id}/retry": runDataRetryInput,
  "PUT /workspace/data": workspaceDataUpdateInput,
  "PUT /workspace/policy": workspacePolicyUpdateInput,
  "PUT /workspace/directory": directoryInput,
  "POST /workspace/directory/sync": directorySyncInput,
  "PUT /workspace/sso": workspaceSsoInput,
  "POST /workspace/sso/revoke-sessions": ssoSessionRevocationInput,
  "PUT /operator/workspace-sso": ssoBindingInput,
  "POST /operator/workspace-sso/recover": ssoRecoveryInput,
  "PUT /workspace/audit/stream": auditStreamInput,
  "PUT /workspace/billing": billingProfileUpdateInput,
  "PUT /workspace/usage/projects/{id}": projectLimitsUpdateInput,
  "PUT /operator/workspace-billing": billingBindingInput,
  "PUT /operator/workspace-allowance": workspaceAllowanceInput,
  "POST /workspace/connectors": connectorInput,
  "PUT /workspace/connectors/{id}": connectorInput,
  "POST /workspace/connectors/{id}/rotate": empty,
  "POST /workspace/service-accounts": serviceAccountInput,
  "PATCH /workspace/service-accounts/{id}": serviceAccountInput,
  "POST /workspace/service-accounts/{id}/tokens": serviceTokenInput,
  "POST /workspaces": workspaceInput,
  "PUT /workspace": workspaceInput,
  "POST /workspace/invitations": workspaceInvitationInput,
  "POST /workspace/invitations/accept": workspaceAcceptInput,
  "POST /workspace/invitations/preview": workspaceAcceptInput,
  "POST /workspace/transfer": workspaceTransferInput,
  "PATCH /workspace/members/{id}": workspaceRoleInput,
  "POST /diagnostics/browser": browserDiagnosticSchema,
  "POST /feedback": feedbackSchema,
  "POST /findings/{id}/github-issue": githubIssueInputSchema,
  "POST /runs/{id}/budget": runBudgetSchema,
  "POST /runs/{id}/support-access": supportAccessSchema,
  "POST /findings/views/search": findingViewWorkspaceSchema,
  "PUT /findings/views/{id}": findingViewInputSchema,
  "DELETE /findings/views/{id}": findingViewWorkspaceSchema,
  "POST /connection-requests": connectionRequestInput,
  "PUT /projects/{id}/files": uploadSchema,
  "DELETE /projects/{id}/files": deleteFileSchema,
  "POST /operator/logs/search": logSearchSchema,
  "POST /operator/cleanup/acknowledge": cleanupAcknowledgementSchema,
  "POST /reviews/search": reviewSearchSchema,
  "POST /reviews/repositories": reviewRepositoriesSchema,
  "POST /reviews/decision": reviewDecisionSchema,
  "PUT /account/cost-alert": z
    .object({
      thresholdCents: z.number().int().min(1).max(100000000).nullable(),
    })
    .strict(),
  "PUT /account": accountLimitsSchema,
  "PUT /account/evidence-retention": evidenceRetentionSchema,
  "PUT /account/provider-keys": savedProviderKeySchema,
  "DELETE /account/provider-keys": providerKeyChoiceSchema,
  "PUT /account/provider-key-default": providerKeyChoiceSchema,
  "PUT /account/openai-key": openAIKeySchema,
  "PUT /account/provider-keys/anthropic": openAIKeySchema,
  "PUT /account/provider-keys/google": openAIKeySchema,
  "PUT /account/webhook": webhookInputSchema,
  "POST /account/webhook/recipients": alertRecipientSchema,
  "PUT /account/webhook/mention": webhookMentionSchema,
  "POST /projects": projectSchema,
  "PATCH /projects/{id}": projectPatchSchema,
  "POST /setup": setupSchema,
  "PATCH /agents/{id}": agentPatchSchema,
  "POST /agents/{id}/organization": agentOrganizationSchema,
  "POST /agents/{id}/copy": agentCopySchema,
  "PUT /account/launch-defaults": launchDefaultsSchema,
  "PATCH /account/launch-defaults": launchDefaultsPatchSchema,
  "PUT /projects/{id}/api-tokens": apiCredentialSchema,
  "DELETE /projects/{id}/api-tokens": apiCredentialDeleteSchema,
  "PUT /projects/{id}/credentials": credentialSchema,
  "DELETE /projects/{id}/credentials": credentialNameSchema,
  "PUT /projects/{id}/login-credentials": loginUpdateSchema,
  "POST /agents": agentSchema,
  "PUT /agents/{id}": agentSchema,
  "POST /agents/{id}/runs": runStartSchema,
  "POST /agents/{id}/preflight": runStartSchema,
  "POST /runs/{id}/control": runControlSchema,
  "POST /runs/{id}/continue": continuationSchema,
  "POST /findings/{id}/verify-fix": verifyFixInputSchema,
  "POST /findings/{id}/fix-request": empty,
  "POST /findings/{id}/fix-request/check": empty,
  "POST /findings/{id}/repair": repairRequestSchema,
  "PUT /agents/{id}/verification-defaults": agentVerificationDefaultSchema,
  "PUT /projects/{id}/verification": verificationSettingsSchema,
  "PUT /projects/{id}/repairs": repairSettingsSchema,
  "POST /findings/{id}/regression": empty,
  "PUT /regressions/{id}": regressionSettingsSchema,
  "PUT /findings/{id}/group": groupingSchema,
  "PUT /findings/{id}/attachments": attachmentSelectionSchema,
  "PUT /projects/{id}/issue-access": issueAccessInput,
  "PUT /projects/{id}/issue-tracking": issueSettingsInput,
  "POST /projects/{id}/issue-preview": issuePreviewInput,
  "POST /projects/{id}/issue": issueActionInput,
  "POST /findings/{id}/linear": linearFindingInputSchema,
  "POST /findings/{id}/linear/search": linearSearchSchema,
  "PUT /projects/{id}/linear": linearProjectSchema,
  "POST /findings/search": findingQueueQuerySchema,
  "POST /findings/export": findingExportQuerySchema,
  "PUT /integrations/jira": jiraConnectionSchema,
  "POST /findings/{id}/jira": jiraIssueInputSchema,
  "PUT /findings/{id}/read": findingReadSchema,
  "POST /history/search": historyQuerySchema,
  "POST /findings/team": z
    .object({ workspaceOwner: z.string().max(200).optional() })
    .strict(),
  "POST /findings/workflow": z
    .object({ workspaceOwner: z.string().max(200).optional() })
    .strict(),
  "PUT /findings/{id}/queue": findingQueueUpdateSchema,
  "PUT /findings/workflow": workflowSchema,
  "POST /findings/notifications/read": z
    .object({
      ids: z.array(z.string().uuid()).min(1).max(100),
      workspaceOwner: z.string().max(200).optional(),
    })
    .strict(),
  "POST /tests": customerTestSchema,
  "POST /tests/{id}/cleanup": empty,
  "POST /findings/team/leave": empty,
  "POST /findings/team/invites": findingTeamInviteSchema,
  "POST /quickstart/plan": quickstartInput,
  "POST /quickstart/approve": quickstartApprovalSchema,
  "PUT /deployments/github/rules/{id}": deploymentRuleChangeSchema,
  "POST /deployments/github/rules": deploymentRuleSchema,
  "POST /findings/team/invites/accept": findingTeamInviteAcceptSchema,
  "POST /tokens": tokenSchema,
  "POST /account/webhook/test": empty,
  "PUT /operator/accounts/{userId}/allowance": allowanceChangeSchema,
  "PUT /operator/limits": platformLimitChangeSchema,
  "POST /operator/admins/match": operatorMatchSchema,
  "PUT /operator/admins/{userId}": operatorChangeSchema,
  "DELETE /operator/admins/{userId}": operatorRemovalSchema,
  "PUT /operator/accounts/{userId}/cost-reconciliation":
    costReconciliationSchema,
};
