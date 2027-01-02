import {
  forkRequest,
  recoverForkForRetry,
  reviewFork,
} from "./repair-approval.ts";
import { forkApprover } from "./repair-fork.ts";
import { effectiveFixRule } from "./repair-rules.ts";
import { repairRevision } from "./repair.ts";
import { findingCodePattern, findingIdForCode } from "./finding-code.ts";
import {
  addAlertRecipient,
  listAlertRecipients,
  removeAlertRecipient,
} from "./alert-recipients.ts";
import {
  isPersonOwner,
  memberId,
  personOwner,
  identityKind,
  personIdPattern,
  requireClerkOrganizations,
} from "./identity.ts";
import { centsText } from "./pricing.ts";
import {
  allowSupportAccess,
  endSupportAccess,
  listSharedRuns,
  readSharedRun,
  supportAccess,
} from "./support-access.ts";
import { listOperatorAccounts } from "./operator-accounts.ts";
import { readCiRuns } from "./ci-runs.ts";
import { listOperatorRuns } from "./operator-runs.ts";
import { readOperatorOverview } from "./operator-overview.ts";
import { AdmissionCapacityError } from "./admission-errors.ts";
import { requireProjectAllowance } from "./project-allowances.ts";
import { workspaceBillingAPI } from "./workspace-billing.ts";
import { jsonBody } from "./request-body.ts";
export { jsonBody };
import { workspaceConnectorAPI } from "./connector-api.ts";
import type { Agent, AgentInput, Finding, Project, Run } from "./domain.ts";
import { listConnectors, requireAgentExecution } from "./connectors.ts";
import { runDataExport } from "./run-data-export.ts";
import { workspaceDataAPI } from "./workspace-data-api.ts";
import { workspacePolicyAPI } from "./workspace-policy-api.ts";
import { allowedWorkspaceModels } from "./workspace-policy-inputs.ts";
import {
  describeAdvice,
  modelGroup,
  settingsAdvice,
  suggestedCostCents,
  type RunSettings,
} from "./run-advice.ts";
import {
  workspacePolicy,
  requireWorkspaceRunPolicy,
  requireWorkspacePolicy,
} from "./workspace-policy.ts";
import { workspaceDirectoryAPI } from "./workspace-directory.ts";
import { workspaceSsoAPI } from "./workspace-sso.ts";
import { workspaceAuditAPI } from "./workspace-audit.ts";
import { auditWorkspaceExport } from "./workspace-audit-events.ts";
import { serviceAccountAPI } from "./service-accounts.ts";
import {
  authorizeAutomationEdit,
  requireAutomationAuthority,
  saveAutomationGrant,
} from "./automation-grants.ts";
import {
  normalizeApiPath,
  workspacePermission,
} from "./workspace-permissions.ts";
import {
  operationQuery,
  withWorkspaceRequest,
  currentWorkspaceRequest,
  requireWorkspaceGrant,
} from "./workspace-request.ts";
import { workspaceAPI } from "./workspaces.ts";
import {
  linearFindingInputSchema,
  linearSearchSchema,
} from "./linear-inputs.ts";
import {
  connectJira,
  createJiraIssue,
  jiraIssueInputSchema,
  disconnectJira,
  findingJira,
  jiraStatus,
} from "./jira.ts";
import { exportFindingQueue } from "./finding-export.ts";
import { prepareVerification } from "./verification.ts";
import { requireHostedPolicy } from "./native-execution.ts";
import { listPreviewChecks, readPreviewCheck } from "./preview-checks.ts";
import { previewChecksQuerySchema } from "./deployment-inputs.ts";
import {
  addPrivateRepository,
  privateBranches,
  readPrivateCode,
  workspaceBranches,
} from "./private-repositories.ts";
import {
  agentVerificationDefault,
  saveAgentVerificationDefault,
  verificationMinutesSchema,
} from "./verification-settings.ts";
import { changeRunBudget } from "./run-budget.ts";
import {
  newProjectVerification,
  verificationStatus,
  saveVerificationSettings,
} from "./verification-settings.ts";
import {
  organizeAgent,
  agentOrganizationSchema,
} from "./agent-organization.ts";
import { RateLimitError } from "./request-rates.ts";
import {
  approvalWait,
  queuedStartWait,
  runWait,
  waitForChange,
} from "./waits.ts";
import {
  DatabaseUnavailableError,
  OperatorLogsError,
  httpFailure,
} from "./http-errors.ts";
import {
  ProviderKeyRequiredError,
  defaultKeyStatus,
  providerKeyCatalog,
  selectedProviderKey,
  storedProviderKey,
} from "./provider-key-storage.ts";
import {
  changeSavedProviderKey,
  setDefaultProviderKey,
} from "./account-provider-keys.ts";
import {
  providerIdSchema,
  providerKeyStatus,
  changeProviderKey,
} from "./account-provider-keys.ts";
import {
  currentModel,
  modelProvider,
  PROVIDERS,
  supportsCredits,
} from "./models.ts";
import { listGeneratedFiles, readGeneratedFile } from "./generated-files.ts";
import { requireSelectedInputFiles } from "./project-files.ts";
import {
  listProjectFiles,
  uploadProjectFile,
  deleteProjectFile,
  readProjectFile,
} from "./project-files.ts";
import { acknowledgeDeletedAccountCleanup } from "./deleted-account-recovery.ts";
import { requireAccountNotDeleted } from "./account-status.ts";
import { readOperationalHealth } from "./operation-backlog.ts";
import { markFindingRead, presentFinding } from "./finding-reading.ts";
import {
  findingReproduction,
  findingRecording,
  recordingResponse,
} from "./finding-reproduction.ts";
import {
  listApiCredentials,
  runApiTokens,
  saveApiCredential,
} from "./api-credentials.ts";
import { workspaceHistory, workspaceByteLimit } from "./workspace-history.ts";
import { workspaceSummary } from "./workspace-summary-store.ts";
import { randomUUID } from "node:crypto";
import {
  operatorLogsStatus,
  searchOperationalLogs,
  logSearchSchema,
  admitOperationalQuery,
} from "./operator-logs.ts";
import { withLogContext, currentLogContext } from "./operational-logs.ts";
import { log } from "./operational-logs.ts";
import { agentPatchSchema, agentCopySchema } from "./domain.ts";
import {
  launchDefaults,
  launchDefaultsSchema,
  launchDefaultsPatchSchema,
  patchLaunchDefaults,
} from "./launch-defaults.ts";
import {
  payableModel,
  requirePayableModel,
  schedulePaymentPlan,
  withDefaultModel,
} from "./default-model.ts";
import { agentSettingsRevision } from "./agent-settings.ts";
import { futureModelSettings } from "./agent-model-settings.ts";
import { discordRunThreadUrl } from "./discord-run-threads.ts";
import { displayActivity } from "./activity.ts";
import { logFailure, observe, recordRequestFailure } from "./observability.ts";
import { receiveBrowserDiagnostic } from "./browser-diagnostics.ts";
import { sendFeedback } from "./feedback.ts";
import { readRunDiagnostics } from "./run-diagnostics.ts";
import { MODELS, MODEL_IDS, modelPrice, runModel } from "./models.ts";
import {
  reviewGithub,
  searchReviews,
  decideReview,
  hostedReviewMedia,
  reviewMedia,
} from "./reviews.ts";
import {
  reviewDecisionSchema,
  reviewSearchSchema,
  reviewRepositoriesSchema,
} from "./review-inputs.ts";
import { repairStatus } from "./repair.ts";
import { settleRepairForRetry } from "./repair-settle.ts";
import { repairRequestSchema, repairSettingsSchema } from "./repair-plan.ts";
import { PRIVATE_FIX_MESSAGE, repairRepository } from "./repair-github.ts";
import { runStartSchema, evidenceDetail } from "./domain.ts";
import { runDetailSince } from "./run-detail-updates.ts";
import { runRecordsSince } from "./run-records-since.ts";
import {
  saveRegression,
  regressionDetail,
  updateRegression,
  protectRegression,
  regressionSettingsSchema,
} from "./regression-tests.ts";
import { groupFinding, groupingSchema } from "./finding-history.ts";
import {
  credentialSchema,
  runControlSchema,
  verifyFixInputSchema,
  quickstartApprovalSchema,
  deploymentRuleChangeSchema,
  findingReadSchema,
  customerInputSchemas,
  queuedStartWaitQuery,
  runDetailQuery,
} from "./customer-inputs.ts";
import {
  accountLimits,
  changeAllowance,
  costReconciliationSchema,
} from "./account-allowances.ts";
import { isOperator, requireOperator } from "./operator-access.ts";
import { operatorAdminsAPI } from "./operator-admins.ts";
import { operatorLimitsAPI } from "./operator-limits.ts";
import { benchmarkAdmin, benchmarksAPI } from "./benchmarks.ts";
import {
  monthlyCommittedCents,
  PLATFORM_OWNER,
  platformLimits,
} from "./platform-limits.ts";
import { localRuntime } from "./runtime.ts";
import {
  availableExecutions,
  requireAvailableExecution,
  modelRuntimeReady,
} from "./execution-readiness.ts";
import { saveLogin, LOGIN_CREDENTIAL } from "./login-credentials.ts";
import {
  findingReport,
  saveAttachments,
  evidenceScreenshot,
} from "./finding-report.ts";
import { createHmac, timingSafeEqual } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import * as z from "zod";
import { PostgresStore } from "./postgres.ts";
import { evidenceExpired, expiredRun } from "./evidence-retention.ts";
import { billingStatus, createCheckout } from "./billing.ts";
import {
  changeDeploymentRule,
  deploymentSettings,
  privateRepositoriesAvailable,
  disconnectInstallation,
  installationRepositories,
  saveDeploymentRule,
} from "./github-deployments.ts";
import {
  availableCreditMicros,
  creditUnavailableReason,
  hostedCreditsEnabled,
  requireSchedulePayment,
} from "./prepaid.ts";
import {
  endActionGrant,
  gateAgentAction,
  listActionApprovals,
  readActionApproval,
} from "./action-approvals.ts";
import {
  createConnectionRequest,
  getConnectionRequest,
} from "./device-connections.ts";
import {
  ensure,
  UserError,
  MODEL,
  agentSchema,
  redact,
  evidenceSummary,
  setupSchema,
  prepareProject,
  validateAgentProject,
  validationError,
} from "./domain.ts";
import { digest, seal } from "./secrets.ts";
import {
  enqueue,
  startManualRun,
  cancelQueuedStart,
  queuedStartView,
  continueRun,
  command,
  missingServices,
  hostedServiceCheck,
  validateTestAgent,
  usageLedger,
  hostedRunCount,
} from "./hosted-runs.ts";
import {
  createToken,
  requiredScope,
  requireSchedulePermission,
} from "./customer-access.ts";
import type { CustomerAccess } from "./customer-access.ts";
import { customerLifecycle, hostedProject } from "./customer-lifecycle.ts";
import { publishedGuide } from "./customer-guide.ts";
import {
  OpenAIKeyError,
  openaiKeyStatus,
  checkModelAccess,
  saveOpenAIKey,
  deleteOpenAIKey,
} from "./account-openai.ts";
import {
  findingResolutions,
  fixReview,
  resolutionRunSql,
} from "./fix-check.ts";
import { appOrigin } from "./agent-oauth.ts";
import { guardLuxTestSchedule } from "./self-test.ts";
import { preflight } from "./preflight.ts";
import {
  editedScheduleTime,
  initialScheduleTime,
  scheduleEnabled,
  validateSchedule,
} from "./schedule.ts";
import {
  editedAgent,
  repeatsAgent,
  repositoryAgent,
  sameProjectOrigin,
} from "./repository-address.ts";
import { planQuickstart } from "./quickstart.ts";
import { softwareSecretName, isCatalogPlan } from "./software-plan.ts";
import {
  issueClients,
  saveIssueAccess,
  issueGrant,
  linkableTeams,
  auditIssueRequest,
} from "./issue-access.ts";
import { issuePreviewInput, tracker } from "./issue-inputs.ts";
import {
  destinations,
  issueSettings,
  previewIssue,
  projectIssues,
  saveIssueRoute,
  runIssueAction,
} from "./issue-tracking.ts";
import { githubIssueReport } from "./github-issue.ts";
import {
  githubIssueDraft,
  issueAllowedIn,
  privateIssueMessage,
} from "./github-issue-draft.ts";
import {
  githubIssueInputSchema,
  repositoryBranchesSchema,
} from "./github-issue-inputs.ts";
import {
  findingViews,
  saveFindingView,
  deleteFindingView,
} from "./finding-views.ts";
import {
  findingViewInputSchema,
  findingViewWorkspaceSchema,
} from "./finding-view-inputs.ts";
import { DatabaseMigrationError, requireCurrentSchema } from "./schema.ts";
import { IssueNotFound } from "./user-error.ts";
import { accountCost, runCost, runSourceCosts } from "./costs.ts";
import { costAlertSettings, monthlyCost, setCostAlert } from "./cost-alerts.ts";
import {
  deleteWebhook,
  listWebhooks,
  saveWebhook,
  sendTestWebhook,
  setWebhookMention,
  webhookStatus,
  emailAlertStatus,
} from "./outgoing-webhook.ts";
import {
  createLinearIssue,
  findingLinearContext,
  projectLinearSettings,
  saveProjectLinear,
  disconnectLinear,
  linearIssues,
  linearLink,
  linearStatus,
  linearTeams,
  linkLinearIssue,
  pendingLinearTeam,
  recoverLinearIssue,
} from "./linear.ts";
import {
  acceptFindingTeamInvite,
  cancelFindingTeamInvite,
  createFindingTeamInvite,
  findingNotifications,
  findingTeam,
  findingWorkspaces,
  getFindingWorkflow,
  listFindingQueue,
  findingQueueActivity,
  markFindingNotificationsRead,
  REMOVED_PROJECT_NAME,
  removeFindingTeamMember,
  requireFindingTeamAdmin,
  requireFindingWorkspace,
  saveFindingWorkflow,
  storeForFindingMember,
  asQueueAdmin,
  asQueueMember,
  updateFindingQueue,
} from "./finding-queue.ts";
import {
  cancelFixRequest,
  findingFixStatus,
  markFindingFixed,
  projectWatchesDeploys,
  findingFixWait,
} from "./fix-request.ts";

// A run changes when its record, related records, usage, worker, reservation
// or evidence retention changes. Clients poll this instead of the full detail.
// Events and evidence are never edited, so the newest sequence covers them and
// related_updated reads only the kinds that can change after they are saved.
async function runRevision(store: PostgresStore, owner: string, id: string) {
  const result = await store.query(
    `SELECT data->>'state' AS state, data->>'updatedAt' AS run_updated,
      data->>'nativeLastReconciledAt' AS native_reconciled,
      data->>'nativeReconciliationFailures' AS native_failures,
      (SELECT max(sequence)::text FROM lux_records
       WHERE owner=$1 AND ((kind='run' AND id=$2) OR
         (kind IN ('event','evidence','finding','coverage','resource')
           AND data->>'runId'=$2::text))) AS last_record,
      (SELECT max(data->>'updatedAt') FROM lux_records
       WHERE owner=$1 AND kind IN ('finding','coverage','resource')
         AND data->>'runId'=$2::text) AS related_updated,
      (SELECT max(updated_at)::text FROM lux_model_usage
       WHERE owner=$1 AND run_id=$2) AS model_updated,
      (SELECT concat_ws(':',state,error,expires_at::text,
        heartbeat_at::text,compute_stopped_at::text)
       FROM lux_jobs WHERE owner=$1 AND run_id=$2) AS worker,
      (SELECT concat_ws(':',count(*)::text,max(settled_at)::text,
        max(machine_stopped_at)::text) FROM lux_reservations
       WHERE owner=$1 AND run_id=$2) AS reservation,
      COALESCE(p.days,30) AS retention_days,
      (${expiredRun}) AS evidence_expired
     FROM lux_records r LEFT JOIN lux_evidence_retention p ON p.owner=r.owner
     WHERE r.owner=$1 AND r.kind='run' AND r.id=$2`,
    [owner, id],
  );
  ensure(result.rows[0], "Run not found.", 404);
  const { state, ...version } = result.rows[0];
  return {
    state: state as string,
    revision: JSON.stringify({ state, ...version }),
    evidenceExpired: version.evidence_expired === true,
  };
}

// Saves a project that stays: it checks its findings by default. Temporary
// customer tests keep their own limits and don't use this.
function createProject(
  store: PostgresStore,
  input: Parameters<typeof prepareProject>[0],
  existing: Parameters<typeof prepareProject>[1],
) {
  return store.insert("project", {
    ...prepareProject(input, existing),
    ...newProjectVerification(),
  });
}

export function csrf(owner: string) {
  ensure(process.env.LUX_CSRF_SECRET, "LUX_CSRF_SECRET is required.", 503);
  return createHmac("sha256", process.env.LUX_CSRF_SECRET)
    .update(owner)
    .digest("hex");
}

// Only a signed-in writer gets the key for their drafts in this workspace.
// Keep it separate from the workspace-wide CSRF token and stable across sign-in.
export function investigationDraftKey(owner: string) {
  return createHmac("sha256", process.env.LUX_CSRF_SECRET!)
    .update(
      JSON.stringify([
        "investigation",
        currentWorkspaceRequest()!.actor,
        owner,
      ]),
    )
    .digest("base64");
}
function webhookKind(request: Request) {
  return z
    .enum(["automation", "github", "slack", "discord", "email"])
    .optional()
    .parse(new URL(request.url).searchParams.get("kind") ?? undefined);
}
// Start at the transport boundary, before authentication or body parsing. An
// internal hostedAPI call inherits this ID instead of inventing a second one.
// Record returned errors too, including failures before hostedAPI is reached.
export function requestDiagnostics(
  request: Request,
  work: () => Response | Promise<Response>,
) {
  const requestId = randomUUID();
  return withLogContext({ requestId, method: request.method }, () =>
    observe("http.request", { method: request.method }, async () => {
      let response: Response;
      try {
        response = await work();
      } catch (error) {
        response = failure(error);
      }
      const headers = new Headers(response.headers);
      headers.set("X-Lux-Request-Id", requestId);
      return new Response(response.body, {
        status: response.status,
        statusText: response.statusText,
        headers,
      });
    }),
  );
}
export function failure(error: unknown) {
  const { cause, status } = httpFailure(error);
  const serverFailure = status >= 500;
  // Inside a request, the error goes on that request's one log line. A refusal
  // goes there too, so support can see why a customer is stuck.
  if (!recordRequestFailure(error) && serverFailure)
    log.error("Hosted request failed", error);
  return Response.json(
    {
      ...(currentLogContext()?.requestId
        ? { requestId: currentLogContext()!.requestId }
        : {}),
      ...(cause instanceof OpenAIKeyError ||
      cause instanceof ProviderKeyRequiredError ||
      cause instanceof DatabaseMigrationError ||
      cause instanceof DatabaseUnavailableError ||
      cause instanceof OperatorLogsError ||
      cause instanceof RateLimitError
        ? { code: cause.code }
        : {}),
      ...(cause instanceof IssueNotFound ? { clear: cause.clear } : {}),
      error:
        serverFailure &&
        !(cause instanceof OpenAIKeyError) &&
        !(cause instanceof DatabaseUnavailableError) &&
        !(cause instanceof OperatorLogsError)
          ? "Lux is temporarily unavailable. Please try again later."
          : cause instanceof z.ZodError
            ? validationError(cause)
            : redact((cause as Error).message),
    },
    {
      status,
      headers: {
        "Cache-Control": "no-store",
        ...(cause instanceof RateLimitError
          ? { "Retry-After": String(cause.retryAfter) }
          : {}),
      },
    },
  );
}
export { logFailure } from "./observability.ts";
// A plain-text refusal for providers, with its reason on the request's log line.
export function refusal(message: string, status: number) {
  recordRequestFailure(new UserError(message, status));
  return new Response(message, { status });
}
// Saved evidence never changes, so the hash of its stored object names the
// image. A repeat view costs one database read and no storage download; the
// owner and retention checks still run first. The shortest retention is one
// day, so a private copy kept for five minutes adds little to it.
const SCREENSHOT_CACHE = "private, max-age=300";
// How many findings a finding page offers to group with.
const GROUPING_FINDINGS = 100;
// What a person needs to pick the finding that this one repeats.
const groupingFields = [
  "id",
  "projectId",
  "status",
  "title",
  "surface",
  "createdAt",
  "observedAt",
  "duplicateOf",
  "regressionOf",
  "duplicateReason",
] as const;
type GroupingFinding = Pick<Finding, (typeof groupingFields)[number]>;
// The instructions Lux gives its agent are most of a run's size. Only the full
// run and its export include them.
const withoutPrompts = (run: Run) => ({ ...run, prompts: undefined });
const groupingFinding = (finding: Finding) =>
  Object.fromEntries(
    groupingFields.map((field) => [field, finding[field]]),
  ) as GroupingFinding;
const groupingFindingSql = `jsonb_strip_nulls(jsonb_build_object(${groupingFields
  .map((field) => `'${field}',data->'${field}'`)
  .join(",")}))`;
async function screenshotResponse(
  store: PostgresStore,
  id: string,
  request: Request,
) {
  const saved = await store.stored("evidence", id);
  const etag = `"${saved.blob?.hash || digest(JSON.stringify(saved))}"`;
  const headers = { ETag: etag, "Cache-Control": SCREENSHOT_CACHE };
  const known = (request.headers.get("if-none-match") || "")
    .split(",")
    .map((tag) => tag.trim().replace(/^W\//, ""));
  if (saved.observation.hasScreenshot && known.includes(etag))
    return new Response(null, { status: 304, headers });
  const evidence = await store.hydrate(saved);
  return new Response(new Uint8Array(evidenceScreenshot(evidence)), {
    headers: {
      ...headers,
      "Content-Type": evidence.observation.screenshot!.mediaType,
    },
  });
}

export async function hostedAPI(
  request: Request,
  owner: string,
  access?: CustomerAccess,
  sharedStore?: PostgresStore,
  identity?: { userId: string; email?: string },
): Promise<Response> {
  return withWorkspaceRequest(
    request,
    access?.actor || owner,
    access,
    async (context) => {
      const store =
        sharedStore?.owner === context.owner
          ? sharedStore
          : new PostgresStore(context.owner, sharedStore?.pool);
      const response = await scopedHostedAPI(
        request,
        context.owner,
        access
          ? {
              ...access,
              owner: context.owner,
              actor: context.actor,
              scopes: [...context.scopes],
            }
          : undefined,
        store,
        identity,
      );
      if (
        response.ok &&
        request.method === "GET" &&
        normalizeApiPath(new URL(request.url).pathname).endsWith("/export")
      )
        await auditWorkspaceExport(store, currentWorkspaceRequest());
      return response;
    },
  );
}

// The first projects with the names of what is saved for them.
async function projectsWithCredentials(store: PostgresStore) {
  const page = await workspaceHistory(
    store,
    { kind: "project", pageSize: 100 },
    { includeRelated: false },
  );
  const projects = page.items.map(
    ({ credentialNames: _credentialNames, ...project }) => project,
  );
  const credentials = await store.query(
    "SELECT project_id,name FROM lux_secrets WHERE owner=$1 AND project_id=ANY($2::uuid[]) ORDER BY CASE WHEN name='login' THEN 0 ELSE 1 END,project_id,name LIMIT 1000",
    [store.owner, projects.map((project) => project.id)],
  );
  return { projects, nextProject: page.nextCursor, credentials };
}

async function scopedHostedAPI(
  request: Request,
  owner: string,
  access?: CustomerAccess,
  sharedStore?: PostgresStore,
  identity?: { userId: string; email?: string },
): Promise<Response> {
  const path = new URL(request.url).pathname;
  const runId = path.match(/\/runs\/([a-f0-9-]{36})(?:\/|$)/)?.[1];
  return withLogContext(
    { owner, requestId: currentLogContext()?.requestId || randomUUID() },
    () =>
      observe("api.request", { runId, method: request.method }, async () => {
        const store = sharedStore || new PostgresStore(owner);
        await requireCurrentSchema(store);
        await requireAccountNotDeleted(store);
        return auditIssueRequest(store, access, request, async () => {
          const gate = access
            ? await gateAgentAction(store, access, request)
            : ({ kind: "open" } as const);
          if (gate.kind === "approval") return gate.response;
          if (gate.kind === "open")
            return handleHostedAPI(request, owner, access, store, identity);
          // The approval is spent only when the action succeeds.
          try {
            const response = await handleHostedAPI(
              request,
              owner,
              access,
              store,
              gate.approverEmail
                ? {
                    userId: memberId(owner),
                    email: gate.approverEmail,
                  }
                : identity,
              gate.issueGrant,
            );
            if (!response.ok) await gate.release();
            return response;
          } catch (error) {
            await gate.release();
            throw error;
          }
        });
      }),
  );
}
// Checks who pays for an edit and who may make it. An edit of only the model,
// its key or its payment method needs nothing more, so it is saved here. Call it
// in the transaction that read the agent.
async function saveModelSettings(
  store: PostgresStore,
  current: Agent,
  input: AgentInput,
  project?: Project,
) {
  if (current.schedulePaymentMethod)
    input.schedulePaymentMethod ??= current.schedulePaymentMethod;
  if (
    current.schedulePaymentMethod !== "prepaid" ||
    !supportsCredits(input.model, input.execution)
  )
    requireSchedulePayment(input);
  await requirePayableModel(store, input, current);
  // PUT keeps an omitted identity. Check it before saving only the model too,
  // and authorize both sides of a replacement.
  await authorizeAutomationEdit(store, current, input);
  const future = futureModelSettings(current, input);
  if (!future) return;
  requireHostedPolicy({ ...input, regression: current.regression });
  await validateTestAgent(store, input);
  validateAgentProject(
    input,
    project ?? (await store.get("project", input.projectId)),
  );
  if (future.providerKeyId)
    await selectedProviderKey(
      store,
      modelProvider(future.model),
      future.providerKeyId,
    );
  return store.update("agent", current.id, future);
}
// Routes that bring other people into an account. A password server has one
// owner, so these routes, and creating a company workspace, refuse there.
const CLERK_ORGANIZATION_PATHS =
  /^\/api\/(?:workspace\/(?:sso|directory)|operator\/workspace-sso)(?:\/|$)/;

async function handleHostedAPI(
  request: Request,
  owner: string,
  access?: CustomerAccess,
  sharedStore?: PostgresStore,
  identity?: { userId: string; email?: string },
  approvedIssueGrant?: string,
): Promise<Response> {
  const store = sharedStore || new PostgresStore(owner),
    path = normalizeApiPath(new URL(request.url).pathname).replace(
      /^\/api\/v1(?=\/|$)/,
      "/api",
    ),
    method = request.method;
  const runSource = access?.id?.startsWith("chat:slack:")
    ? "slack"
    : access?.id?.startsWith("chat:discord:")
      ? "discord"
      : access
        ? "api"
        : "web";
  await requireCurrentSchema(store);
  if (CLERK_ORGANIZATION_PATHS.test(path)) requireClerkOrganizations();
  const send = (data: unknown, status = 200) =>
    Response.json(data, { status, headers: { "Cache-Control": "no-store" } });
  // Saved regression checks repeat fixed steps, so they need no more than they use.
  const adviceFor = async (
    agent: RunSettings & Pick<Agent, "regression" | "nativeRegression">,
  ) => {
    const advice =
      agent.regression || agent.nativeRegression
        ? undefined
        : settingsAdvice(
            agent,
            allowedWorkspaceModels(await workspacePolicy(store)),
          );
    return advice ? { settingsAdvice: advice } : {};
  };
  const sendAgent = async (agent: Agent, status = 200) =>
    send({ ...agent, ...(await adviceFor(agent)) }, status);
  const userId =
    identity?.userId || memberId(currentWorkspaceRequest()?.actor || owner);
  const inviteEmail = identity?.email || "";
  // Browser sessions carry the verified email. API tokens look it up once.
  const signInEmail = async () =>
    identity
      ? identity.email
      : isPersonOwner(owner)
        ? (await import("./customer-account.ts")).verifiedAccountEmail(owner)
        : undefined;
  if (access) {
    ensure(
      !path.startsWith("/api/account/billing") ||
        (path === "/api/account/billing" && method === "GET"),
      "Manage billing through a signed-in browser session.",
      403,
    );
    ensure(
      access.owner === owner &&
        access.scopes.includes(
          currentWorkspaceRequest()?.company
            ? workspacePermission(method, path, currentWorkspaceRequest()?.role)
            : requiredScope(method, path),
        ),
      "API token does not permit this operation.",
      403,
    );
  }
  if (!access && method !== "GET") {
    ensure(
      process.env.APP_ORIGIN &&
        request.headers.get("origin") === process.env.APP_ORIGIN,
      "Cross-origin changes are not permitted.",
      403,
    );
    const token = Buffer.from(request.headers.get("x-lux-csrf") || ""),
      expected = Buffer.from(
        csrf(currentWorkspaceRequest()?.selectedOwner || owner),
      );
    ensure(
      token.length === expected.length && timingSafeEqual(token, expected),
      "Reload before making changes.",
      403,
    );
  }
  const waiter = {
    store,
    actor: currentWorkspaceRequest()?.actor || owner,
    signal: request.signal,
  };
  if (path === "/api/diagnostics/browser" && method === "POST")
    return send(
      await receiveBrowserDiagnostic(await jsonBody(request, 8192), store),
      202,
    );
  if (path === "/api/feedback" && method === "POST")
    return send(
      await sendFeedback(
        store,
        await jsonBody(request, 32768),
        currentWorkspaceRequest()?.actor || owner,
      ),
      202,
    );
  if (
    currentWorkspaceRequest()?.company &&
    method !== "GET" &&
    /^\/api\/findings\/team\/(?:invites|members|leave)/.test(path)
  )
    throw new UserError(
      "Manage company membership through workspace settings or /workspace operations.",
      409,
    );
  const exportId = path.match(/^\/api\/runs\/([a-f0-9-]{36})\/export$/)?.[1];
  if (exportId && method === "GET") {
    const page = await runDataExport(request, store, exportId);
    if (page) return page;
  }
  const billingResponse = await workspaceBillingAPI(request, store, path);
  if (billingResponse) return billingResponse;
  const connectorResponse = await workspaceConnectorAPI(request, store, path);
  if (connectorResponse) return connectorResponse;
  const dataResponse = await workspaceDataAPI(request, store, path);
  if (dataResponse) return dataResponse;
  const policyResponse = await workspacePolicyAPI(request, store, path);
  if (policyResponse) return policyResponse;
  const directoryResponse = await workspaceDirectoryAPI(request, store, path);
  if (directoryResponse) return directoryResponse;
  const ssoResponse = await workspaceSsoAPI(request, store, path);
  if (ssoResponse) return ssoResponse;
  const auditResponse = await workspaceAuditAPI(request, store, path);
  if (auditResponse) return auditResponse;
  const serviceResponse = await serviceAccountAPI(request, store, path);
  if (serviceResponse) return serviceResponse;
  const workspaceResponse = await workspaceAPI(
    request,
    store,
    path,
    identity?.email ||
      (access && /^\/api\/workspaces?(?:\/|$)/.test(path)
        ? await signInEmail()
        : undefined),
  );
  if (workspaceResponse) return workspaceResponse;
  if (
    path === "/api/operator/logs" ||
    path === "/api/operator/logs/open" ||
    path === "/api/operator/logs/search"
  ) {
    await requireOperator(store, "read");
    if (path.endsWith("/open") && method === "GET")
      return new Response(null, {
        status: 303,
        headers: {
          Location: operatorLogsStatus().consoleUrl,
          "Cache-Control": "no-store",
        },
      });
    if (path === "/api/operator/logs" && method === "GET")
      return send(operatorLogsStatus());
    if (path.endsWith("/search") && method === "POST") {
      const input = logSearchSchema.parse(await jsonBody(request));
      await admitOperationalQuery(store);
      const result = await searchOperationalLogs(input);
      log.info("Platform logs searched", {
        actor: owner,
        count: result.events.length,
        partial: result.partial,
      });
      return send(result);
    }
    ensure(false, "Method not allowed.", 405);
  }
  if (path === "/api/operator/cleanup/acknowledge" && method === "POST")
    return send(
      await acknowledgeDeletedAccountCleanup(
        store,
        await jsonBody(request),
        access,
      ),
    );
  const adminsResponse = await operatorAdminsAPI(request, store, path, access);
  if (adminsResponse) return adminsResponse;
  const limitsResponse = await operatorLimitsAPI(request, store, path, access);
  if (limitsResponse) return limitsResponse;
  const benchmarksResponse = await benchmarksAPI(request, store, path, access);
  if (benchmarksResponse) return benchmarksResponse;
  if (path === "/api/operator/health" && method === "GET")
    return send(await readOperationalHealth(store, access));
  if (path === "/api/operator/ci" && method === "GET")
    return send(await readCiRuns(store, operationQuery(request), access));
  if (path === "/api/operator/runs" && method === "GET")
    return send(await listOperatorRuns(store, operationQuery(request), access));
  if (path === "/api/operator/accounts" && method === "GET")
    return send(
      await listOperatorAccounts(store, operationQuery(request), access),
    );
  if (path === "/api/operator/shared-runs" && method === "GET")
    return send(await listSharedRuns(store, access));
  const sharedRun = path.match(
    /^\/api\/operator\/shared-runs\/([a-f0-9-]{36})$/,
  )?.[1];
  if (sharedRun && method === "GET")
    return readSharedRun(
      store,
      sharedRun,
      operationQuery(request),
      access,
      (target, readPath) =>
        handleHostedAPI(
          new Request(new URL(readPath, request.url)),
          target.owner,
          undefined,
          target,
        ),
    );
  const supportRun = path.match(
    /^\/api\/runs\/([a-f0-9-]{36})\/support-access$/,
  )?.[1];
  if (supportRun) {
    if (method === "GET") return send(await supportAccess(store, supportRun));
    if (method === "POST")
      return send(
        await allowSupportAccess(
          store,
          supportRun,
          await jsonBody(request),
          currentWorkspaceRequest()?.actor || owner,
        ),
      );
    if (method === "DELETE")
      return send(await endSupportAccess(store, supportRun));
    ensure(false, "Method not allowed.", 405);
  }
  if (path === "/api/operator/overview" && method === "GET")
    return send(
      await readOperatorOverview(store, operationQuery(request), access),
    );
  const operatorAccount = path.match(
    /^\/api\/operator\/accounts\/(user_[A-Za-z0-9_-]+)\/allowance$/,
  );
  if (operatorAccount) {
    await requireOperator(store, method === "GET" ? "read" : "edit");
    const target = new PostgresStore(
      personOwner(operatorAccount[1]!),
      store.pool,
    );
    if (method === "GET") return send(await accountLimits(target));
    if (method === "PUT")
      return send(
        await changeAllowance(target, owner, await jsonBody(request)),
      );
    ensure(false, "Method not allowed.", 405);
  }
  const costReconciliation = path.match(
    /^\/api\/operator\/accounts\/(user_[A-Za-z0-9_-]+)\/cost-reconciliation$/,
  );
  if (costReconciliation) {
    await requireOperator(store, "edit");
    ensure(method === "PUT", "Method not allowed.", 405);
    const input = costReconciliationSchema.parse(await jsonBody(request));
    ensure(input.periodEnd > input.periodStart, "Invalid billing period.");
    const target = new PostgresStore(
      personOwner(costReconciliation[1]!),
      store.pool,
    );
    const result = await target.transaction(async () => {
      const previous = (
        await target.query(
          `SELECT provider,period_start,period_end,scope,actual_usd_micros,
            source,actor,recorded_at FROM lux_cost_reconciliations
           WHERE owner=$1 AND provider=$2 AND period_start=$3 AND period_end=$4
             AND scope=$5 FOR UPDATE`,
          [
            target.owner,
            input.provider,
            input.periodStart,
            input.periodEnd,
            input.scope,
          ],
        )
      ).rows[0];
      if (
        previous &&
        Number(previous.actual_usd_micros) === input.actualUsdMicros &&
        previous.source === input.source
      )
        return previous;
      const saved = await target.query(
        `INSERT INTO lux_cost_reconciliations
        (owner,provider,period_start,period_end,scope,actual_usd_micros,source,actor)
       VALUES($1,$2,$3,$4,$5,$6,$7,$8)
       ON CONFLICT(owner,provider,period_start,period_end,scope) DO UPDATE SET
        actual_usd_micros=EXCLUDED.actual_usd_micros,
        source=EXCLUDED.source,actor=EXCLUDED.actor,recorded_at=now()
       RETURNING provider,period_start,period_end,scope,actual_usd_micros,source,actor,recorded_at`,
        [
          target.owner,
          input.provider,
          input.periodStart,
          input.periodEnd,
          input.scope,
          input.actualUsdMicros,
          input.source,
          owner,
        ],
      );
      await target.query(
        `INSERT INTO lux_cost_reconciliation_audit
         (owner,provider,period_start,period_end,scope,previous_value,new_value,actor)
         VALUES($1,$2,$3,$4,$5,$6,$7,$8)`,
        [
          target.owner,
          input.provider,
          input.periodStart,
          input.periodEnd,
          input.scope,
          previous ? JSON.stringify(previous) : null,
          JSON.stringify({
            actualUsdMicros: input.actualUsdMicros,
            source: input.source,
          }),
          owner,
        ],
      );
      return saved.rows[0];
    });
    return send(result);
  }
  if (path === "/api/approvals" && method === "GET")
    return send(await listActionApprovals(store));
  const approvalRequest = path.match(
    /^\/api\/approvals\/requests\/([a-f0-9-]{36})$/,
  )?.[1];
  if (approvalRequest && method === "GET")
    return send(await readActionApproval(store, approvalRequest));
  const approvalWaitId = path.match(
    /^\/api\/approvals\/requests\/([a-f0-9-]{36})\/wait$/,
  )?.[1];
  if (approvalWaitId && method === "GET")
    return send(
      await waitForChange({ ...waiter, everyMs: 2000 }, () =>
        approvalWait(store, approvalWaitId),
      ),
    );
  const approvalGrant = path.match(
    /^\/api\/approvals\/grants\/([a-f0-9-]{36})$/,
  )?.[1];
  if (approvalGrant && method === "DELETE")
    return send(await endActionGrant(store, approvalGrant));
  if (path === "/api/connection-requests" && method === "POST")
    return send(
      await createConnectionRequest(store, await jsonBody(request)),
      201,
    );
  const connectionRequestId = path.match(
    /^\/api\/connection-requests\/([a-f0-9-]{36})$/,
  )?.[1];
  if (connectionRequestId && method === "GET")
    return send(await getConnectionRequest(store, connectionRequestId, access));
  if (path === "/api/connections" && method === "GET") {
    return send(
      (
        await store.query(
          "SELECT id,name,device_name,mcp_verified_at,redirect_uri,scopes,created_at,expires_at,revoked_at,last_used_at FROM lux_agent_connections WHERE owner=$1 AND code_used AND expires_at>now() ORDER BY created_at DESC LIMIT 20",
          [owner],
        )
      ).rows,
    );
  }
  const connectionId = path.match(/^\/api\/connections\/([a-f0-9-]{36})$/)?.[1];
  if (connectionId && method === "DELETE") {
    const result = await store.query(
      "UPDATE lux_agent_connections SET revoked_at=COALESCE(revoked_at,now()) WHERE owner=$1 AND id=$2 RETURNING id",
      [owner, z.string().uuid().parse(connectionId)],
    );
    ensure(result.rowCount, "Connection not found.", 404);
    return send({ revoked: true });
  }
  if (path === "/api/tokens") {
    if (method === "POST")
      return send(await createToken(store, await jsonBody(request)), 201);
    if (method === "GET")
      return send(
        (
          await store.query(
            "SELECT id,name,scopes,created_at,expires_at,revoked_at,last_used_at FROM lux_customer_tokens WHERE owner=$1 ORDER BY created_at DESC",
            [owner],
          )
        ).rows,
      );
  }
  const tokenId = path.match(/^\/api\/tokens\/([a-f0-9-]{36})$/)?.[1];
  if (tokenId && method === "DELETE") {
    const result = await store.query(
      "UPDATE lux_customer_tokens SET revoked_at=COALESCE(revoked_at,now()) WHERE owner=$1 AND id=$2 RETURNING id",
      [owner, z.string().uuid().parse(tokenId)],
    );
    ensure(result.rowCount, "API token not found.", 404);
    return send({ revoked: true });
  }
  if (path === "/api/account/provider-keys") {
    if (method === "GET") return send(await providerKeyCatalog(store));
    if (method === "PUT" || method === "DELETE")
      return send(
        await changeSavedProviderKey(
          store,
          await jsonBody(request, 2048),
          method === "DELETE",
        ),
      );
  }
  if (path === "/api/account/provider-key-default" && method === "PUT")
    return send(
      await setDefaultProviderKey(store, await jsonBody(request, 256)),
    );
  const providerKeyRoute = path.match(
    /^\/api\/account\/provider-keys\/(anthropic|google)$/,
  );
  if (providerKeyRoute) {
    const provider = providerIdSchema.parse(providerKeyRoute[1]);
    if (method === "GET") return send(await providerKeyStatus(store, provider));
    if (method === "PUT" || method === "DELETE")
      return send(
        await changeProviderKey(
          store,
          provider,
          method === "PUT" ? await jsonBody(request, 2048) : undefined,
          method === "DELETE",
        ),
      );
  }
  if (path === "/api/account/openai-key") {
    if (method === "GET") return send(await openaiKeyStatus(store));
    if (method === "PUT")
      return send(await saveOpenAIKey(store, await jsonBody(request, 2048)));
    if (method === "DELETE") return send(await deleteOpenAIKey(store));
  }
  if (path === "/api/account/costs" && method === "GET") {
    const [bySource, account, alert] = await Promise.all([
      runSourceCosts(store),
      accountCost(store),
      costAlertSettings(store),
    ]);
    return send({
      ...account,
      monthly: await monthlyCost(store, bySource),
      bySource,
      alert,
    });
  }
  if (path === "/api/account/cost-alert") {
    if (method === "GET") return send(await costAlertSettings(store));
    if (method === "PUT")
      return send(await setCostAlert(store, await jsonBody(request, 128)));
    ensure(false, "Method not allowed.", 405);
  }
  if (path === "/api/account/billing" && method === "GET")
    return send(await billingStatus(store, !hostedCreditsEnabled()));
  if (path === "/api/account/billing/checkout" && method === "POST") {
    ensure(
      hostedCreditsEnabled(),
      "Lux credits are unavailable. Use your own provider key.",
      410,
    );
    return send(await createCheckout(store, await jsonBody(request, 256)));
  }
  if (path === "/api/reviews/media" && method === "GET")
    return reviewMedia(store, request);
  if (path === "/api/reviews" && method === "GET") {
    const value = await deploymentSettings(store);
    return send({
      configured: value.configured,
      installations: value.installations,
    });
  }
  if (path === "/api/reviews/repositories" && method === "POST") {
    const input = reviewRepositoriesSchema.parse(await jsonBody(request, 1024));
    return send(
      await installationRepositories(store, input.installationId, input.page),
    );
  }
  if (path === "/api/reviews/search" && method === "POST") {
    const input = reviewSearchSchema.parse(await jsonBody(request, 1024));
    return send(
      hostedReviewMedia(
        await searchReviews(store, input),
        input.installationId,
        access ? "/api/v1" : "/api",
        access ? undefined : store.owner,
      ),
    );
  }
  if (path === "/api/reviews/decision" && method === "POST") {
    const input = reviewDecisionSchema.parse(await jsonBody(request, 32768));
    const { api } = await reviewGithub(store, {
      installationId: input.installationId,
      repository: input.repository,
    });
    return send(await decideReview(api, input, store));
  }
  if (path === "/api/repositories/branches" && method === "GET") {
    const { repository, link } = repositoryBranchesSchema.parse(
      operationQuery(request),
    );
    return send(await workspaceBranches(store, repository, link));
  }
  if (path === "/api/repositories/private/branches" && method === "GET") {
    const { installationId, repositoryId } = operationQuery(request);
    return send(
      await privateBranches(store, {
        installationId: Number(installationId),
        repositoryId: Number(repositoryId),
      }),
    );
  }
  if (path === "/api/repositories/private" && method === "POST")
    return send(
      await addPrivateRepository(
        store,
        await jsonBody(request, 1024),
        (input, existing) =>
          createProject(store, hostedProject(input), existing),
      ),
      201,
    );
  if (path.startsWith("/api/deployments/github")) {
    const url = new URL(request.url);
    if (path === "/api/deployments/github" && method === "GET")
      return send(await deploymentSettings(store));
    if (path === "/api/deployments/github/preview-checks" && method === "GET")
      return send(
        await listPreviewChecks(
          store,
          previewChecksQuerySchema.parse(operationQuery(request)).limit,
        ),
      );
    const checkId = path.match(
      /^\/api\/deployments\/github\/preview-checks\/([a-f0-9-]{36})$/,
    )?.[1];
    if (checkId && method === "GET")
      return send(await readPreviewCheck(store, z.uuid().parse(checkId)));
    if (path === "/api/deployments/github/repositories" && method === "GET") {
      const installationId = z.coerce
        .number()
        .int()
        .positive()
        .safe()
        .parse(url.searchParams.get("installationId"));
      const page = z.coerce
        .number()
        .int()
        .min(1)
        .max(100)
        .parse(url.searchParams.get("page") || "1");
      return send(await installationRepositories(store, installationId, page));
    }
    if (path === "/api/deployments/github/rules" && method === "POST")
      return send(
        await saveDeploymentRule(store, await jsonBody(request, 1024)),
        201,
      );
    const ruleId = path.match(
      /^\/api\/deployments\/github\/rules\/([a-f0-9-]{36})$/,
    )?.[1];
    if (ruleId && method === "PUT") {
      const value = deploymentRuleChangeSchema.parse(
        await jsonBody(request, 128),
      );
      return send(await changeDeploymentRule(store, ruleId, value.enabled));
    }
    if (ruleId && method === "DELETE")
      return send(await changeDeploymentRule(store, ruleId, null));
    const installationId = path.match(
      /^\/api\/deployments\/github\/installations\/(\d+)$/,
    )?.[1];
    if (installationId && method === "DELETE") {
      const parsedInstallationId = Number(installationId);
      ensure(
        Number.isSafeInteger(parsedInstallationId) && parsedInstallationId > 0,
        "GitHub installation not found.",
        404,
      );
      return send(await disconnectInstallation(store, parsedInstallationId));
    }
    ensure(false, "Method not allowed.", 405);
  }
  if (path === "/api/account/webhooks" && method === "GET")
    return send(await listWebhooks(store));
  if (path === "/api/account/webhook/email" && method === "GET")
    return send(emailAlertStatus(await signInEmail()));
  if (path === "/api/account/webhook/recipients") {
    if (method === "GET") return send(await listAlertRecipients(store));
    if (method === "POST")
      return send(
        await addAlertRecipient(
          store,
          await jsonBody(request, 4096),
          currentWorkspaceRequest()?.actor || owner,
          await signInEmail(),
        ),
        201,
      );
    ensure(false, "Method not allowed.", 405);
  }
  const recipientId = path.match(
    /^\/api\/account\/webhook\/recipients\/([a-f0-9-]{36})$/,
  )?.[1];
  if (recipientId && method === "DELETE")
    return send(await removeAlertRecipient(store, z.uuid().parse(recipientId)));
  if (path === "/api/account/webhook") {
    if (method === "GET") return send(await webhookStatus(store));
    if (method === "PUT") {
      const input = await jsonBody(request, 4096);
      return send(
        await saveWebhook(
          store,
          input,
          input?.kind === "email" ? await signInEmail() : undefined,
        ),
      );
    }
    if (method === "DELETE")
      return send(await deleteWebhook(store, webhookKind(request)));
    ensure(false, "Method not allowed.", 405);
  }
  if (path === "/api/account/webhook/test" && method === "POST") {
    return send(await sendTestWebhook(store, undefined, webhookKind(request)));
  }
  if (path === "/api/account/webhook/mention" && method === "PUT")
    return send(await setWebhookMention(store, await jsonBody(request, 256)));
  if (path === "/api/findings/workspaces" && method === "GET")
    return send(await findingWorkspaces(store, userId, inviteEmail));
  const findingViewId = path.match(
    /^\/api\/findings\/views\/([a-f0-9-]{36})$/,
  )?.[1];
  if (
    (path === "/api/findings/views/search" && method === "POST") ||
    (findingViewId && ["PUT", "DELETE"].includes(method))
  ) {
    const input = (
      method === "PUT" ? findingViewInputSchema : findingViewWorkspaceSchema
    ).parse(await jsonBody(request));
    const workspace = await requireFindingWorkspace(
      store,
      owner,
      input.workspaceOwner || null,
      userId,
      access,
    );
    if (!findingViewId) return send(await findingViews(workspace, userId));
    return send(
      method === "PUT"
        ? await saveFindingView(workspace, userId, findingViewId, input)
        : await deleteFindingView(workspace, userId, findingViewId),
    );
  }
  if (path === "/api/findings/search" && method === "POST") {
    const input = await jsonBody(request);
    const workspace = await requireFindingWorkspace(
      store,
      owner,
      typeof input.workspaceOwner === "string" ? input.workspaceOwner : null,
      userId,
      access,
    );
    return send(await listFindingQueue(workspace, input, userId));
  }
  if (path === "/api/findings/export" && method === "POST") {
    const input = await jsonBody(request);
    const workspace = await requireFindingWorkspace(
      store,
      owner,
      typeof input.workspaceOwner === "string" ? input.workspaceOwner : null,
      userId,
      access,
    );
    return exportFindingQueue(workspace, input, userId);
  }
  const readFindingId = path.match(
    /^\/api\/findings\/([a-f0-9-]{36})\/read$/,
  )?.[1];
  if (readFindingId && method === "PUT") {
    findingReadSchema.parse(await jsonBody(request));
    const workspace = await storeForFindingMember(
      store,
      owner,
      userId,
      readFindingId,
    );
    return send(await markFindingRead(workspace, readFindingId, userId));
  }
  const reproductionMatch = path.match(
    /^\/api\/findings\/([a-f0-9-]{36})\/(reproduction|recording)$/,
  );
  if (reproductionMatch && method === "GET") {
    const id = reproductionMatch[1]!;
    const workspace = await storeForFindingMember(store, owner, userId, id, {
      readsFinding: true,
    });
    if (reproductionMatch[2] === "recording") {
      const reproduction = await findingRecording(workspace, id);
      ensure(!reproduction.expired, "Evidence expired.", 410);
      return recordingResponse(
        reproduction.recording,
        request.headers.get("range"),
      );
    }
    return send((await findingReproduction(workspace, id)).detail);
  }
  if (
    path === "/api/findings/workflow" &&
    (method === "GET" || method === "POST")
  ) {
    const body = method === "POST" ? await jsonBody(request) : {};
    const requestedOwner =
      method === "POST"
        ? typeof body.workspaceOwner === "string"
          ? body.workspaceOwner
          : null
        : new URL(request.url).searchParams.get("workspaceOwner");
    const workspace = await requireFindingWorkspace(
      store,
      owner,
      requestedOwner,
      userId,
      access,
    );
    return send(await getFindingWorkflow(workspace));
  }
  if (path === "/api/findings/workflow" && method === "PUT") {
    const requestedOwner = new URL(request.url).searchParams.get(
      "workspaceOwner",
    );
    const workspace = await requireFindingWorkspace(
      store,
      owner,
      requestedOwner,
      userId,
      access,
    );
    await requireFindingTeamAdmin(workspace, userId);
    const states = await jsonBody(request);
    return send(
      await asQueueAdmin(workspace, userId, () =>
        saveFindingWorkflow(workspace, states),
      ),
    );
  }
  if (path === "/api/findings/notifications" && method === "GET") {
    return send(await findingNotifications(store, userId));
  }
  if (path === "/api/findings/notifications/read" && method === "POST") {
    const input = z
      .object({
        ids: z.array(z.string().uuid()).min(1).max(100),
        workspaceOwner: z.string().max(200).optional(),
      })
      .strict()
      .parse(await jsonBody(request));
    const workspace = await requireFindingWorkspace(
      store,
      owner,
      typeof input.workspaceOwner === "string" ? input.workspaceOwner : null,
      userId,
      access,
    );
    return send(
      await markFindingNotificationsRead(workspace, userId, input.ids),
    );
  }
  if (
    path === "/api/findings/team" &&
    (method === "GET" || method === "POST")
  ) {
    const body = method === "POST" ? await jsonBody(request) : {};
    const requestedOwner =
      method === "POST"
        ? typeof body.workspaceOwner === "string"
          ? body.workspaceOwner
          : null
        : new URL(request.url).searchParams.get("workspaceOwner");
    const workspace = await requireFindingWorkspace(
      store,
      owner,
      requestedOwner,
      userId,
      access,
    );
    return send(await findingTeam(workspace));
  }
  if (path === "/api/findings/team/leave" && method === "POST") {
    const workspace = await requireFindingWorkspace(
      store,
      owner,
      new URL(request.url).searchParams.get("workspaceOwner"),
      userId,
      access,
    );
    ensure(
      workspace.owner !== owner,
      "The workspace owner cannot leave its own queue.",
      409,
    );
    z.object({})
      .strict()
      .parse(await jsonBody(request));
    return send(await removeFindingTeamMember(workspace, userId, userId));
  }
  if (path === "/api/findings/team/invites" && method === "POST") {
    const workspace = await requireFindingWorkspace(
      store,
      owner,
      new URL(request.url).searchParams.get("workspaceOwner"),
      userId,
      access,
    );
    await requireFindingTeamAdmin(workspace, userId);
    return send(
      await createFindingTeamInvite(
        workspace,
        userId,
        await jsonBody(request),
        appOrigin(),
      ),
      201,
    );
  }
  const inviteAccept = path === "/api/findings/team/invites/accept";
  if (inviteAccept && method === "POST") {
    ensure(
      inviteEmail,
      "A verified sign-in email is required to accept this invitation.",
      403,
    );
    return send(
      await acceptFindingTeamInvite(
        store,
        userId,
        inviteEmail,
        await jsonBody(request),
      ),
    );
  }
  const inviteDelete = path.match(
    /^\/api\/findings\/team\/invites\/([a-f0-9-]{36})$/,
  )?.[1];
  if (inviteDelete && method === "DELETE") {
    const workspace = await requireFindingWorkspace(
      store,
      owner,
      new URL(request.url).searchParams.get("workspaceOwner"),
      userId,
      access,
    );
    await requireFindingTeamAdmin(workspace, userId);
    return send(
      await asQueueAdmin(workspace, userId, () =>
        cancelFindingTeamInvite(workspace, inviteDelete),
      ),
    );
  }
  const memberDelete = path.match(
    /^\/api\/findings\/team\/members\/([A-Za-z0-9_-]+)$/,
  )?.[1];
  if (
    memberDelete &&
    personIdPattern().test(memberDelete) &&
    method === "DELETE"
  ) {
    const workspace = await requireFindingWorkspace(
      store,
      owner,
      new URL(request.url).searchParams.get("workspaceOwner"),
      userId,
      access,
    );
    await requireFindingTeamAdmin(workspace, userId);
    return send(await removeFindingTeamMember(workspace, memberDelete, userId));
  }
  // Only this read takes a code. Every other finding route takes the ID it
  // returns, so approvals and spending checks see one form of address.
  const findingCode = path.match(/^\/api\/findings\/([^/]+)\/queue$/)?.[1];
  const queuePath =
    method === "GET" && findingCode && findingCodePattern.test(findingCode)
      ? `/api/findings/${await findingIdForCode(
          store,
          findingCode,
          userId,
          new URL(request.url).searchParams.get("workspaceOwner"),
        )}/queue`
      : path;
  const queueItem = queuePath.match(
    /^\/api\/findings\/([a-f0-9-]{36})\/(queue|activity)$/,
  );
  if (queueItem) {
    const id = queueItem[1]!;
    const workspace = await storeForFindingMember(store, owner, userId, id, {
      readsFinding: queueItem[2] === "queue" && method === "GET",
    });
    if (queueItem[2] === "queue" && method === "PUT")
      return send(
        await updateFindingQueue(
          workspace,
          id,
          userId,
          await jsonBody(request),
        ),
      );
    if (queueItem[2] === "queue" && method === "GET") {
      const finding = await workspace.get("finding", id);
      const root = finding.duplicateOf || finding.id;
      const seen = ["confirmed", "duplicate"];
      const withFinding = <T extends GroupingFinding>(
        rows: { data: T }[],
        opened: T,
      ) => {
        const items = rows
          .map((row) => row.data)
          .filter((item) => item.projectId === finding.projectId);
        return items.some((item) => item.id === finding.id)
          ? items
          : [...items, opened];
      };
      const readResolved = async () => {
        // Only this finding, its original and their duplicates decide its result.
        // They are all in one project. Asking for that here would make Postgres
        // read the whole project.
        const related = await workspace.query(
          `SELECT data FROM lux_records WHERE owner=$1 AND kind='finding'
           AND data->>'status'=ANY($2::text[])
           AND (id=$3::uuid OR data->>'duplicateOf'=$3::text)
           ORDER BY sequence DESC`,
          [workspace.owner, seen, root],
        );
        const family = withFinding<Finding>(related.rows, finding);
        const runs = await workspace.query(
          `SELECT ${resolutionRunSql} AS data FROM lux_records WHERE owner=$1 AND kind='run'
               AND COALESCE(data->'nativeCheck'->>'findingId',data->'fixCheck'->>'findingId')=ANY($2::text[])`,
          [
            workspace.owner,
            family
              .filter((item) => ["suspected", ...seen].includes(item.status))
              .map((item) => item.id),
          ],
        );
        return findingResolutions(
          family,
          runs.rows.map((row) => row.data),
        );
      };
      const [
        project,
        newest,
        resolved,
        activity,
        workflow,
        fixStatus,
        fixDeploys,
      ] = await Promise.all([
        // Deleting a project keeps its findings, so the project may be gone.
        workspace
          .query(
            "SELECT data->>'name' AS name FROM lux_records WHERE owner=$1 AND kind='project' AND id=$2",
            [workspace.owner, finding.projectId],
          )
          .then((result) => result.rows[0] as { name: string } | undefined),
        // The newest findings that this one can be grouped with.
        workspace.query(
          `SELECT ${groupingFindingSql} AS data FROM lux_records WHERE owner=$1 AND kind='finding'
           AND data->>'projectId'=$2 AND data->>'status'=ANY($3::text[])
           ORDER BY sequence DESC LIMIT ${GROUPING_FINDINGS}`,
          [workspace.owner, finding.projectId, seen],
        ),
        readResolved(),
        findingQueueActivity(workspace, id),
        getFindingWorkflow(workspace),
        findingFixStatus(workspace, finding),
        projectWatchesDeploys(workspace, finding.projectId),
      ]);
      return send({
        workspaceOwner: workspace.owner,
        canVerify: workspace.owner === owner,
        finding: {
          ...presentFinding(
            resolved.find((item) => item.id === id)!,
            userId,
          ),
          projectName: project?.name || REMOVED_PROJECT_NAME,
        },
        groupingFindings: withFinding<GroupingFinding>(
          newest.rows,
          groupingFinding(finding),
        )
          .filter((item) =>
            ["confirmed", "suspected", "duplicate"].includes(item.status),
          )
          .slice(0, GROUPING_FINDINGS),
        activity,
        workflow: workflow.states,
        fixStatus,
        fixDeploys,
        fixWait:
          fixStatus?.state === "waiting_for_deploy" && fixDeploys
            ? await findingFixWait(workspace, finding)
            : undefined,
      });
    }
    if (queueItem[2] === "activity" && method === "GET")
      return send(await findingQueueActivity(workspace, id));
  }
  // Fix checks bill the signed-in account, so like verify-fix this works only
  // on findings in that account.
  const fixRequest = path.match(
    /^\/api\/findings\/([a-f0-9-]{36})\/fix-request(\/check)?$/,
  );
  const fixRequestId = fixRequest?.[1];
  if (fixRequestId && method === "POST") {
    customerInputSchemas[
      fixRequest[2]
        ? "POST /findings/{id}/fix-request/check"
        : "POST /findings/{id}/fix-request"
    ]!.parse(await jsonBody(request));
    return send(
      await markFindingFixed(store, fixRequestId, userId, !!fixRequest[2]),
    );
  }
  if (fixRequestId && !fixRequest[2] && method === "DELETE")
    return send(await cancelFixRequest(store, fixRequestId, userId));
  if (path === "/api/issue-access" && method === "GET") {
    ensure(!access, "Manage issue access in the dashboard.", 403);
    return send(await issueClients(store));
  }
  if (access?.transport === "mcp") {
    ensure(
      !(method === "PUT" && /^\/api\/projects\/[^/]+\/linear$/.test(path)) &&
        !(
          method !== "GET" && /^\/api\/integrations\/(jira|linear)$/.test(path)
        ) &&
        path !== "/api/issue-tracking/destinations",
      "Manage trackers in the dashboard.",
      403,
    );
  }
  if (path === "/api/issue-tracking" && method === "GET")
    return send(await issueSettings(store));
  if (path === "/api/issue-tracking/destinations" && method === "GET")
    return send(
      await destinations(store, tracker.parse(operationQuery(request).tracker)),
    );
  const issues = path.match(
    /^\/api\/projects\/([a-f0-9-]{36})\/(issue-tracking|issue-access|issue-preview|issue)$/,
  );
  if (issues) {
    const projectId = issues[1]!;
    // Queue members file in the tracker the queue's owner chose, as with the
    // finding shortcuts. An agent's access stays in its own workspace.
    const issueStore = (findingId: string) =>
      access ? store : storeForFindingMember(store, owner, userId, findingId);
    if (issues[2] === "issue-access" && method === "PUT") {
      ensure(!access, "Manage issue access in the dashboard.", 403);
      return send(
        await saveIssueAccess(store, projectId, await jsonBody(request, 1024)),
      );
    }
    if (issues[2] === "issue-tracking") {
      if (method === "GET") return send(await projectIssues(store, projectId));
      if (method === "PUT") {
        ensure(!access, "Change issue settings in the dashboard.", 403);
        return send(
          await saveIssueRoute(store, projectId, await jsonBody(request, 2048)),
        );
      }
    }
    if (method === "POST" && issues[2] === "issue-preview") {
      const { findingId } = issuePreviewInput.parse(
        await jsonBody(request, 512),
      );
      return send(
        await previewIssue(await issueStore(findingId), projectId, findingId),
      );
    }
    if (method === "POST" && issues[2] === "issue") {
      const authorize = access
        ? async () => {
            ensure(
              approvedIssueGrant &&
                (await issueGrant(store, projectId, access)) ===
                  approvedIssueGrant,
              "Request approval again.",
              403,
            );
          }
        : undefined;
      const input = await jsonBody(request, 1024);
      const { findingId } = issuePreviewInput.strip().parse(input);
      const workspace = await issueStore(findingId);
      return send(
        await runIssueAction(
          workspace,
          projectId,
          input,
          authorize,
          access
            ? undefined
            : () => asQueueMember(workspace, userId, async () => {}),
          !access && workspace.owner === owner,
        ),
      );
    }
    ensure(false, "Method not allowed.", 405);
  }
  const codeId = path.match(/^\/api\/findings\/([a-f0-9-]{36})\/code$/)?.[1];
  if (codeId && method === "GET") {
    // A chat would copy the code to its own servers.
    ensure(
      !access?.id.startsWith("chat:"),
      "Open this finding in Lux to read its code.",
      403,
    );
    return send(await readPrivateCode(store, z.uuid().parse(codeId)));
  }
  const githubIssueId = path.match(
    /^\/api\/findings\/([a-f0-9-]{36})\/github-issue$/,
  )?.[1];
  if (githubIssueId && ["GET", "POST"].includes(method)) {
    const workspace = await storeForFindingMember(
      store,
      owner,
      userId,
      githubIssueId,
      { readsFinding: true },
    );
    ensure(
      !(
        await workspace.query(
          `SELECT FROM lux_records f JOIN lux_issue_routes r
             ON r.owner=f.owner AND r.project_id::text=f.data->>'projectId'
           WHERE f.owner=$1 AND f.kind='finding' AND f.id=$2`,
          [workspace.owner, githubIssueId],
        )
      ).rowCount,
      "Use the project's issue preview.",
      409,
    );
    const report = await githubIssueReport(workspace, githubIssueId);
    if (method === "GET") return send(report);
    const input = githubIssueInputSchema.parse(await jsonBody(request, 1024));
    ensure(issueAllowedIn(report, input.repository), privateIssueMessage, 409);
    return send(githubIssueDraft(report, input.repository));
  }
  const sharedReport = path.match(
    /^\/api\/findings\/([a-f0-9-]{36})\/report$/,
  )?.[1];
  if (sharedReport && method === "GET") {
    const workspace = await storeForFindingMember(
      store,
      owner,
      userId,
      sharedReport,
      { readsFinding: true },
    );
    return Response.json(await findingReport(workspace, sharedReport), {
      headers: {
        "Cache-Control": "no-store",
        "Content-Disposition": `attachment; filename="finding-${sharedReport}.json"`,
      },
    });
  }
  if (path === "/api/integrations/jira") {
    if (method === "GET") return send(await jiraStatus(store));
    if (method === "PUT")
      return send(await connectJira(store, await jsonBody(request, 4096)));
    if (method === "DELETE") return send(await disconnectJira(store));
    ensure(false, "Method not allowed.", 405);
  }
  const jiraFinding = path.match(
    /^\/api\/findings\/([a-f0-9-]{36})\/jira$/,
  )?.[1];
  if (jiraFinding) {
    // Members file issues in the project the workspace owner connected.
    const workspace = await storeForFindingMember(
      store,
      owner,
      userId,
      jiraFinding,
      { readsFinding: method === "GET" },
    );
    if (method === "GET")
      return send(await findingJira(workspace, jiraFinding));
    if (method === "POST") {
      ensure(
        access?.transport !== "mcp",
        "Use the project issue preview and request approval.",
        403,
      );
      const input = await jsonBody(request, 256);
      if (access) jiraIssueInputSchema.parse(input);
      return send(
        await createJiraIssue(workspace, jiraFinding, input, () =>
          asQueueMember(workspace, userId, async () => {}),
        ),
      );
    }
    ensure(false, "Method not allowed.", 405);
  }
  const linearProject = path.match(
    /^\/api\/projects\/([a-f0-9-]{36})\/linear$/,
  )?.[1];
  if (linearProject && ["GET", "PUT"].includes(method)) {
    // Connection and default changes remain with the account that authorized
    // Linear. Members can use an explicitly configured project destination.
    return send(
      method === "GET"
        ? await projectLinearSettings(store, linearProject)
        : await saveProjectLinear(
            store,
            linearProject,
            await jsonBody(request, 1024),
          ),
    );
  }
  const linearFinding = path.match(
    /^\/api\/findings\/([a-f0-9-]{36})\/linear(?:\/(context|teams|search))?$/,
  );
  if (linearFinding) {
    const id = linearFinding[1]!;
    const workspace = await storeForFindingMember(store, owner, userId, id, {
      readsFinding:
        method === "GET" &&
        (!linearFinding[2] || linearFinding[2] === "context"),
    });
    let allowedTeamId: string | undefined;
    if (workspace.owner !== owner) {
      const finding = await workspace.get("finding", id);
      const destination = await projectLinearSettings(
        workspace,
        finding.projectId,
      );
      ensure(
        destination,
        "The workspace owner must configure a Linear destination for this project first.",
        403,
      );
      allowedTeamId = destination.id;
    }
    const suffix = linearFinding[2];
    const route = (
      await workspace.query(
        `SELECT r.tracker,r.destination,r.label,j.issue_key AS key,j.issue_url AS url
      FROM lux_records f JOIN lux_issue_routes r ON r.owner=f.owner AND r.project_id::text=f.data->>'projectId'
      LEFT JOIN lux_jira_links j ON j.owner=f.owner AND j.finding_id=f.id
      WHERE f.owner=$1 AND f.kind='finding' AND f.id=$2`,
        [workspace.owner, id],
      )
    ).rows[0];
    if (route && (suffix === "search" || suffix === "teams")) {
      ensure(
        route.tracker === "linear",
        "This project does not use Linear.",
        409,
      );
      allowedTeamId = route.destination;
    }
    if (suffix === "context" && method === "GET")
      return send({
        ...(await findingLinearContext(workspace, id)),
        route,
        canSaveDefault:
          workspace.owner === owner &&
          (!access || access.scopes.includes("credentials")),
      });
    if (suffix === "teams" && method === "GET")
      return send(await linearTeams(workspace, allowedTeamId));
    if (suffix === "search" && method === "POST") {
      const input = linearSearchSchema.parse(await jsonBody(request, 1024));
      let teams = allowedTeamId ? [allowedTeamId] : undefined;
      if (route || access?.transport === "mcp") {
        const { projectId } = await workspace.get("finding", id);
        teams = await linkableTeams(workspace, access, projectId);
        ensure(teams?.length, "Choose a private Linear team.", 409);
      }
      return send(await linearIssues(workspace, input.query, teams));
    }
    if (!suffix && method === "GET")
      return send(await linearLink(workspace, id));
    if (!suffix && method === "POST") {
      if (access?.transport === "mcp") {
        const link = await linearLink(workspace, id);
        ensure(
          link,
          "Use the project issue preview and request approval.",
          403,
        );
        return send(link);
      }
      const input = linearFindingInputSchema.parse(
        await jsonBody(request, 1024),
      );
      const member = () => asQueueMember(workspace, userId, async () => {});
      if (!("issueId" in input) && !access && allowedTeamId) {
        // A person can find the issue in a team the project has left. Agents
        // keep to the project's team.
        const team = await pendingLinearTeam(workspace, id);
        if (team && team !== allowedTeamId)
          return send(await recoverLinearIssue(workspace, id, member), 201);
      }
      return send(
        "issueId" in input
          ? await linkLinearIssue(
              workspace,
              id,
              input,
              allowedTeamId ? [allowedTeamId] : undefined,
              (work) => asQueueMember(workspace, userId, work),
            )
          : await createLinearIssue(
              workspace,
              id,
              input,
              allowedTeamId,
              member,
            ),
        201,
      );
    }
    ensure(false, "Method not allowed.", 405);
  }
  if (path.startsWith("/api/integrations/linear")) {
    if (path === "/api/integrations/linear" && method === "GET")
      return send(await linearStatus(store));
    if (path === "/api/integrations/linear/teams" && method === "GET")
      return send(await linearTeams(store));
    if (path === "/api/integrations/linear/issues" && method === "GET")
      return send(
        await linearIssues(
          store,
          new URL(request.url).searchParams.get("query") || "",
          await linkableTeams(store, access),
        ),
      );
    if (path === "/api/integrations/linear" && method === "DELETE")
      return send(await disconnectLinear(store));
    ensure(false, "Method not allowed.", 405);
  }
  const lifecycle = await customerLifecycle(request, store, path);
  if (lifecycle) return lifecycle;
  const regressionFinding = path.match(
    /^\/api\/findings\/([a-f0-9-]{36})\/regression$/,
  )?.[1];
  if (regressionFinding && method === "POST") {
    z.object({})
      .strict()
      .parse(await jsonBody(request));
    return send(await saveRegression(store, regressionFinding), 201);
  }
  if (path === "/api/regressions" && method === "GET")
    return send(await store.regressionAgents());
  const regressionId = path.match(/^\/api\/regressions\/([a-f0-9-]{36})$/)?.[1];
  if (regressionId && method === "GET")
    return send(await regressionDetail(store, regressionId));
  if (regressionId && method === "PUT") {
    const input = regressionSettingsSchema.parse(await jsonBody(request));
    return store.transaction(async () => {
      const current = await store.get("agent", regressionId);
      const next = { ...current, ...input };
      delete next.cronExpression;
      await authorizeAutomationEdit(store, current, next);
      requireSchedulePermission(access, current);
      requireSchedulePermission(access, next);
      await validateTestAgent(store, next);
      return send(await updateRegression(store, regressionId, input));
    });
  }
  const verificationAgent = path.match(
    /^\/api\/agents\/([a-f0-9-]{36})\/verification-defaults$/,
  )?.[1];
  if (verificationAgent && ["GET", "PUT"].includes(method)) {
    if (method === "PUT") {
      const input = await jsonBody(request);
      await store.transaction(async () => {
        await saveAutomationGrant(
          store,
          await store.get("agent", verificationAgent),
        );
        await saveAgentVerificationDefault(store, verificationAgent, input);
      });
    }
    return send(
      await agentVerificationDefault(
        store,
        verificationAgent,
        (await launchDefaults(store)).verificationMaxMinutes,
      ),
    );
  }
  const verificationProject = path.match(
    /^\/api\/projects\/([a-f0-9-]{36})\/verification$/,
  )?.[1];
  if (verificationProject && method === "GET")
    return send(await verificationStatus(store, verificationProject));
  if (verificationProject && method === "PUT")
    return send(
      await saveVerificationSettings(
        store,
        verificationProject,
        await jsonBody(request),
      ),
    );
  const repairProject = path.match(
    /^\/api\/projects\/([a-f0-9-]{36})\/repairs$/,
  )?.[1];
  if (repairProject && method === "GET")
    return send(await repairStatus(store, repairProject));
  if (repairProject && method === "PUT") {
    const expected = request.headers.get("if-match");
    const readProject = async () => {
      const project = await store.get("project", repairProject);
      ensure(
        !expected || expected === repairRevision(project),
        "Project settings changed. Reload before saving.",
        412,
      );
      return project;
    };
    const project = await readProject();
    const settings = repairSettingsSchema.parse(await jsonBody(request));
    const checkRepository = (current: typeof project) =>
      ensure(
        !settings.enabled || !current.privateRepository,
        PRIVATE_FIX_MESSAGE,
        409,
      );
    checkRepository(project);
    if (settings.enabled)
      await repairRepository(store, settings, settings.repository);
    // Validate GitHub outside the account lock, then check the revision
    // and use the latest project in the transaction that saves the choice.
    await store.transaction(async () => {
      const current = await readProject();
      checkRepository(current);
      await store.update("project", current.id, {
        repairSettings: settings,
        repairEnabledAt:
          settings.enabled && !settings.manualOnly
            ? current.repairSettings?.enabled &&
              !current.repairSettings.manualOnly &&
              current.repairEnabledAt
              ? current.repairEnabledAt
              : new Date().toISOString()
            : undefined,
      });
    });
    return send(await repairStatus(store, repairProject));
  }
  const createRepair = path.match(
    /^\/api\/findings\/([a-f0-9-]{36})\/repair$/,
  )?.[1];
  if (createRepair && method === "POST") {
    const body = await jsonBody(request);
    const fork = forkRequest.safeParse(body);
    if (fork.success) {
      ensure(!access, "Sign in to review this fix.", 403);
      if (fork.data.action !== "prepare") {
        ensure(
          !request.headers.has("idempotency-key"),
          "Open the fix to review it.",
          409,
        );
        return send(await reviewFork(store, createRepair, fork.data));
      }
      await forkApprover(store);
      if (fork.data.retry) {
        const recovered = await recoverForkForRetry(store, createRepair);
        if (recovered)
          return send(withoutPrompts(await store.get("run", recovered)));
      }
    }
    const input =
      fork.success && fork.data.action === "prepare"
        ? { publisher: fork.data.publisher, retry: fork.data.retry }
        : repairRequestSchema.parse(body);
    if (input.retry) {
      const settled = await settleRepairForRetry(store, createRepair);
      if (settled?.outcome === "published")
        return send(await store.get("run", settled.runId));
      // Answer instead of throwing: an API request runs in one transaction, and
      // a rollback would lose this result and a renewed GitHub sign-in.
      if (settled && settled.outcome !== "cleared")
        return send({ error: settled.message }, 409);
    }
    const finding = await store.get("finding", createRepair);
    const source = await store.get("run", finding.runId);
    return send(
      withoutPrompts(
        await enqueue(
          store,
          source.agentId,
          false,
          undefined,
          runSource,
          undefined,
          { findingId: finding.id, ...input },
        ),
      ),
      201,
    );
  }
  const fixFinding = path.match(
    /^\/api\/findings\/([a-f0-9-]{36})\/verify-fix$/,
  )?.[1];
  if (fixFinding && method === "GET") {
    const choice = new URL(request.url).searchParams.get("maxMinutes");
    // Check the choice before any read starts.
    const minutes =
      choice === null
        ? undefined
        : verificationMinutesSchema.parse(Number(choice));
    const prepared = await prepareVerification(
      store,
      fixFinding,
      launchDefaults(store),
      minutes,
    );
    const review = fixReview(prepared);
    return send({
      ...review,
      findingId: fixFinding,
      threadUrl: await discordRunThreadUrl(
        store,
        review.sourceRunId,
        fixFinding,
      ),
    });
  }
  if (fixFinding && method === "POST") {
    const input = verifyFixInputSchema.parse(await jsonBody(request));
    const finding = await store.get("finding", fixFinding);
    const source = await store.get("run", finding.runId);
    return send(
      withoutPrompts(
        await enqueue(
          store,
          source.agentId,
          false,
          finding.id,
          runSource,
          undefined,
          undefined,
          input.revision,
          undefined,
          input.maxMinutes,
        ),
      ),
      201,
    );
  }
  if (path === "/api" && method === "GET")
    return send(publishedGuide(privateRepositoriesAvailable()));
  if (path === "/api/summary" && method === "GET")
    return send(await workspaceSummary(store, operationQuery(request)));
  if (path === "/api/history/search" && method === "POST") {
    const input = await jsonBody(request);
    const selectedOwner =
      typeof input.workspaceOwner === "string" ? input.workspaceOwner : null;
    ensure(
      !selectedOwner || selectedOwner === owner || input.kind === "finding",
      "Shared history contains finding summaries only.",
      403,
    );
    const workspace = selectedOwner
      ? await requireFindingWorkspace(
          store,
          owner,
          selectedOwner,
          userId,
          access,
        )
      : store;
    return send(await workspaceHistory(workspace, input));
  }
  if (path === "/api/state" && method === "GET") {
    if (currentWorkspaceRequest()?.role === "billing")
      return send({
        csrf: access ? undefined : csrf(owner),
        model: MODEL,
        hosted: true,
        ready: true,
        permissions: [...currentWorkspaceRequest()!.scopes],
        role: "billing",
        keyPresent: false,
        projects: [],
        agents: [],
        runs: [],
        findings: [],
        usage: await usageLedger(store),
      });
    const version = (
      await store.query(
        `SELECT COALESCE((SELECT revision::text FROM lux_state_revisions WHERE owner=$1),'0') AS value,
          to_char(date_trunc('month',now()),'YYYY-MM') AS month`,
        [owner],
      )
    ).rows[0]!;
    const draftKey =
      !access && currentWorkspaceRequest()?.scopes.includes("write")
        ? investigationDraftKey(owner)
        : undefined;
    // Platform roles change independently of the open company's revision.
    const companyAdmin =
      !access && currentWorkspaceRequest()?.company
        ? await benchmarkAdmin(store)
        : undefined;
    const revision = JSON.stringify([
      companyAdmin ?? null,
      version.value,
      version.month,
      MODEL,
      "bounded-workspace-v1",
      currentWorkspaceRequest()?.role || null,
      currentWorkspaceRequest()?.company
        ? currentWorkspaceRequest()?.scopes
        : null,
      localRuntime(),
      missingServices(),
      access ? null : digest(csrf(owner)),
      draftKey && digest(draftKey),
    ]);
    if (new URL(request.url).searchParams.get("revision") === revision)
      return send({ revision, unchanged: true });
    const [
      { projects, nextProject, credentials },
      agentPage,
      runPage,
      findingPage,
      activePage,
      usage,
      catalog,
      launch,
      operator,
      admin,
      policy,
      connectors,
    ] = await Promise.all([
      projectsWithCredentials(store),
      workspaceHistory(
        store,
        { kind: "agent", pageSize: 100 },
        { includeRelated: false },
      ),
      workspaceHistory(store, { kind: "run", pageSize: 80 }),
      workspaceHistory(store, { kind: "finding", pageSize: 100 }),
      workspaceHistory(store, { kind: "run", pageSize: 20, activeOnly: true }),
      usageLedger(store),
      providerKeyCatalog(store),
      launchDefaults(store),
      isOperator(store),
      access
        ? null
        : companyAdmin === undefined
          ? benchmarkAdmin(store)
          : companyAdmin,
      workspacePolicy(store),
      listConnectors(store),
    ]);
    const openaiKey = {
      ...defaultKeyStatus(catalog.keys, "openai"),
      model: MODEL,
    };
    const agents = agentPage.items.map(
      ({
        latestRun: _latestRun,
        projectName: _projectName,
        projectOrigin: _projectOrigin,
        ...agent
      }) => agent,
    );
    const runs = [
      ...new Map(
        [...runPage.items, ...activePage.items].map((run) => [run.id, run]),
      ).values(),
    ];
    const savedCredentials: Record<string, string[]> = {};
    for (const row of credentials.rows)
      (savedCredentials[row.project_id] ||= []).push(row.name);
    const payload = {
      revision,
      investigationDraftKey: draftKey,
      allowedModels: allowedWorkspaceModels(policy),
      permissions: currentWorkspaceRequest()?.company
        ? [...currentWorkspaceRequest()!.scopes]
        : undefined,
      role: currentWorkspaceRequest()?.role,
      ...(!access ? { csrf: csrf(owner) } : {}),
      model: MODEL,
      defaultModel:
        launch.model ||
        payableModel(catalog.keys, allowedWorkspaceModels(policy)),
      prepaid: hostedCreditsEnabled(),
      keyPresent: openaiKey.configured && openaiKey.validated,
      openaiKey,
      billingKeys: catalog.keys,
      providerKeys: {
        openai: openaiKey,
        anthropic: defaultKeyStatus(catalog.keys, "anthropic"),
        google: defaultKeyStatus(catalog.keys, "google"),
      },
      hosted: true,
      operator,
      ...(admin ? { benchmarkAdmin: { owner: admin, csrf: csrf(admin) } } : {}),
      identity: identityKind(),
      localTargets: localRuntime(),
      connectors,
      availableExecutions: [
        ...new Set([
          ...availableExecutions(),
          ...(connectors.some((item) => !item.revokedAt)
            ? ["local_worker" as const]
            : []),
        ]),
      ].filter(
        (execution) =>
          !policy.executions || policy.executions.includes(execution),
      ),
      ready: missingServices().length === 0,
      projects,
      agents,
      runs,
      findings: findingPage.items,
      bounded: true,
      history: {
        project: nextProject,
        agent: agentPage.nextCursor,
        run: runPage.nextCursor,
        finding: findingPage.nextCursor,
      },
      savedCredentials,
      usage,
    };
    ensure(
      Buffer.byteLength(JSON.stringify(payload)) <= workspaceByteLimit,
      "Workspace response exceeds its size limit.",
      413,
    );
    return send(payload);
  }
  if (path === "/api/projects" && method === "POST") {
    const input = hostedProject(await jsonBody(request));
    return store.transaction(async () =>
      send(await createProject(store, input, await store.list("project")), 201),
    );
  }
  if (path === "/api/models" && method === "GET") {
    const [policy, launch, { keys }] = await Promise.all([
      workspacePolicy(store),
      launchDefaults(store),
      providerKeyCatalog(store),
    ]);
    const allowed = allowedWorkspaceModels(policy);
    return send({
      defaultModel: launch.model || payableModel(keys, allowed),
      models: MODEL_IDS.map((id) => ({
        id,
        name: MODELS[id].name,
        provider: modelProvider(id),
        allowed: allowed.includes(id),
        // False when this server lacks what the model's runtime needs.
        available: modelRuntimeReady(id),
        rates: modelPrice(id),
        group: modelGroup(id),
        suggestedCostCents: suggestedCostCents(id),
      })),
    });
  }
  if (path === "/api/account/launch-defaults") {
    if (method === "PATCH") {
      const { applyToExistingAgents, confirmScheduleChanges, ...patch } =
        launchDefaultsPatchSchema.parse(await jsonBody(request));
      if (patch.execution !== undefined)
        requireAvailableExecution(patch.execution);
      return store.transaction(async () => {
        await requireAccountNotDeleted(store);
        if (patch.model)
          ensure(
            allowedWorkspaceModels(await workspacePolicy(store)).includes(
              patch.model,
            ),
            "Choose a model allowed by workspace policy.",
            403,
          );
        if (!applyToExistingAgents || !patch.model) {
          if (patch.model)
            await requirePayableModel(store, { model: patch.model });
          return send(await patchLaunchDefaults(store, patch));
        }
        const model = patch.model;
        const updated: { id: string; name: string }[] = [];
        const skipped: { id: string; name: string; reason: "archived" }[] = [];
        const rows = await store.query(
          `SELECT a.data, (a.data->>'archivedAt' IS NOT NULL OR t.cleanup_requested_at IS NOT NULL OR t.expires_at<=now()) AS archived
          FROM lux_records a LEFT JOIN lux_tests t ON t.owner=a.owner AND t.project_id::text=a.data->>'projectId'
          WHERE a.owner=$1 AND a.kind='agent' ORDER BY a.sequence`,
          [owner],
        );
        for (const { data } of rows.rows)
          if (data.model) data.model = currentModel(data.model);
        const agents: Agent[] = rows.rows
          .filter((row) => !row.archived)
          .map((row) => row.data);
        const plan = await schedulePaymentPlan(
          store,
          { ...patch, model },
          agents,
        );
        for (const agent of agents) requireSchedulePermission(access, agent);
        if (
          (plan.schedules.length || confirmScheduleChanges !== undefined) &&
          confirmScheduleChanges !== plan.revision
        )
          return send(
            {
              code: "schedule_payment_confirmation_required",
              error: plan.schedules.length
                ? "Use the API or CLI to review and confirm which agents will switch from Lux credits to a provider key."
                : "The plan changed. No agents would switch payment methods. Repeat the request without confirmScheduleChanges.",
              ...plan,
            },
            409,
          );
        const switching = new Set(plan.schedules.map(({ id }) => id));
        const defaults = await patchLaunchDefaults(store, patch);
        const projects = new Map<string, Project>();
        for (const { data: agent, archived } of rows.rows) {
          const item = { id: agent.id, name: agent.name };
          if (archived) {
            skipped.push({ ...item, reason: "archived" });
            continue;
          }
          const input = agentSchema.parse({
            ...agent,
            model,
            ...(modelProvider(agent.model) !== modelProvider(model)
              ? { providerKeyId: null }
              : {}),
            ...(switching.has(agent.id)
              ? { schedulePaymentMethod: "customer_key" }
              : {}),
          });
          if (!input.connectorId) requireAvailableExecution(input.execution);
          await requireAgentExecution(store, input);
          let project = projects.get(input.projectId);
          if (!project) {
            project = await store.get("project", input.projectId);
            projects.set(input.projectId, project);
          }
          // Use the same checks and save as an edit of one agent.
          ensure(
            await saveModelSettings(store, agent, input, project),
            `Could not change ${agent.name}. Edit it on its own.`,
            409,
          );
          updated.push(item);
        }
        return send({ ...defaults, agentModels: { updated, skipped } });
      });
    }
    if (method === "GET") return send(await launchDefaults(store));
    if (method === "PUT") {
      const settings = launchDefaultsSchema.parse(await jsonBody(request));
      const current = await launchDefaults(store);
      requireAvailableExecution(settings.execution);
      if (settings.model)
        ensure(
          allowedWorkspaceModels(await workspacePolicy(store)).includes(
            settings.model,
          ),
          "Choose a model allowed by workspace policy.",
          403,
        );
      if (settings.model)
        await requirePayableModel(
          store,
          settings,
          current.model ? current : undefined,
        );
      await store.query(
        "INSERT INTO lux_launch_defaults(owner,settings) VALUES($1,$2) ON CONFLICT(owner) DO UPDATE SET settings=EXCLUDED.settings",
        [owner, JSON.stringify(settings)],
      );
      return send(settings);
    }
  }
  if (path === "/api/setup" && method === "POST") {
    const raw = await jsonBody(request);
    const validated = setupSchema.parse(raw);
    const defaults = validated.start ? await launchDefaults(store) : {};
    const planned = validated.start
      ? setupSchema.parse({
          ...validated,
          agent: {
            execution: defaults.execution,
            maxMinutes: defaults.maxMinutes,
            maxCostCents: defaults.maxCostCents,
            ...(raw as { agent?: object }).agent,
          },
        })
      : validated;
    const input = {
      ...planned,
      agent: await withDefaultModel(store, planned.agent),
    };
    await requireAgentExecution(store, input.agent, input.project);
    requireSchedulePayment(input.agent);
    await requirePayableModel(store, input.agent);
    validateSchedule(input.agent);
    ensure(
      !scheduleEnabled(input.agent) || initialScheduleTime(input.agent),
      "This schedule has no future run.",
    );
    ensure(
      !access || !input.agent.software || isCatalogPlan(input.agent.software),
      "Software plans require approval in the signed-in Lux workspace.",
      403,
    );
    requireSchedulePermission(access, input.agent);
    ensure(
      !input.start || !access || access.scopes.includes("run"),
      "Launching an agent requires run permission as well as write permission.",
      403,
    );
    ensure(
      !input.start ||
        /^[A-Za-z0-9_-]{16,100}$/.test(
          request.headers.get("idempotency-key") || "",
        ),
      "Supply an Idempotency-Key before launching an agent.",
    );
    return store.transaction(async () => {
      guardLuxTestSchedule(await store.active(), input.agent);
      if (input.agent.providerKeyId)
        await selectedProviderKey(
          store,
          modelProvider(input.agent.model),
          input.agent.providerKeyId,
        );
      const projects = await store.list("project");
      const existing = input.reuseProject
        ? projects.find((project) =>
            sameProjectOrigin(project.origin, input.project.origin),
          )
        : undefined;
      ensure(
        !existing ||
          (!input.project.name &&
            !input.project.notes &&
            !input.project.mcps.length &&
            !input.project.references.length &&
            !input.project.allowLocal &&
            !input.project.sourceRepository &&
            input.project.testAccount !== "dedicated"),
        "When reusing a project, supply only its origin. Change project settings separately.",
      );
      const project =
        existing ||
        (await createProject(store, hostedProject(input.project), projects));
      const agentInput = {
        ...repositoryAgent(
          input.agent,
          project,
          await store.projectAgents(project.id),
        ),
        projectId: project.id,
      };
      validateAgentProject(agentInput, project);
      requireHostedPolicy(agentInput);
      const agent = await store.insert("agent", {
        ...agentInput,
        nextRunAt: initialScheduleTime(agentInput),
      });
      const started = input.start
        ? await startManualRun(store, agent.id, runSource)
        : undefined;
      return send(
        {
          project,
          agent,
          ...(started?.kind === "started"
            ? { run: withoutPrompts(started.run) }
            : {}),
          ...(started?.kind === "queued"
            ? { queuedStart: queuedStartView(agent.id, started.queuedStart) }
            : {}),
          ...(await adviceFor(agent)),
        },
        201,
      );
    });
  }
  if (path === "/api/quickstart/plan" && method === "POST")
    return send(await planQuickstart(store, await jsonBody(request)));
  if (path === "/api/quickstart/approve" && method === "POST") {
    const input = quickstartApprovalSchema.parse(await jsonBody(request));
    return store.transaction(async () => {
      if (input.credentials.length) {
        // Read the effective role and policy while holding the workspace lock.
        await requireWorkspaceGrant(store);
        const context = currentWorkspaceRequest();
        ensure(
          context?.scopes.includes("credentials"),
          "Saving credentials requires the credentials permission.",
          403,
        );
        if (context?.company)
          await requireWorkspacePolicy(store, context, "credentialRoles");
      }
      await requireAgentExecution(store, input.agent, input.project);
      ensure(
        !scheduleEnabled(input.agent),
        "Approve a manual software agent first, then edit its schedule.",
      );
      const required =
        input.agent.software?.credentials.map((item) =>
          softwareSecretName(item.variable),
        ) ?? [];
      ensure(
        input.credentials.length === required.length &&
          input.credentials.every((item) => required.includes(item.name)) &&
          new Set(input.credentials.map((item) => item.name)).size ===
            required.length,
        "Save exactly the credentials in the approved plan.",
      );
      const existing = (await store.list("project")).find((item) =>
        sameProjectOrigin(item.origin, input.project.origin),
      );
      const project =
        existing ||
        (await createProject(
          store,
          hostedProject(input.project),
          await store.list("project"),
        ));
      const agentInput = await withDefaultModel(store, {
        ...input.agent,
        projectId: project.id,
      });
      validateAgentProject(agentInput, project);
      requireSchedulePayment(agentInput);
      await requirePayableModel(store, agentInput);
      requireHostedPolicy(agentInput);
      await validateTestAgent(store, agentInput);
      const agents = await store.projectAgents(project.id);
      const agent =
        agents.find(
          (item) =>
            repeatsAgent(item, agentInput, project) &&
            isDeepStrictEqual(item.software, agentInput.software),
        ) ||
        (await store.insert(
          "agent",
          repositoryAgent(agentInput, project, agents),
        ));
      for (const credential of input.credentials)
        await store.query(
          "INSERT INTO lux_secrets VALUES($1,$2,$3,$4) ON CONFLICT(owner,project_id,name) DO UPDATE SET value=EXCLUDED.value",
          [
            owner,
            project.id,
            credential.name,
            seal(credential.value, `${owner}:${project.id}:${credential.name}`),
          ],
        );
      return send({ project, agent }, 201);
    });
  }
  const projectFiles = path.match(/^\/api\/projects\/([a-f0-9-]{36})\/files$/);
  if (projectFiles) {
    const id = projectFiles[1]!;
    if (method === "GET") return send(await listProjectFiles(store, id));
    if (method === "PUT")
      return send(
        await uploadProjectFile(store, id, await jsonBody(request, 1400000)),
      );
    if (method === "DELETE")
      return send(
        await deleteProjectFile(store, id, await jsonBody(request, 256)),
      );
  }
  const fileDownload = path.match(/^\/api\/files\/([a-f0-9-]{36})$/);
  if (fileDownload && method === "GET")
    return send(await readProjectFile(store, fileDownload[1]!));
  const apiTokenMatch = path.match(
    /^\/api\/projects\/([a-f0-9-]{36})\/api-tokens$/,
  );
  if (apiTokenMatch) {
    const projectId = apiTokenMatch[1]!;
    if (method === "GET")
      return send(await listApiCredentials(store, projectId));
    if (method === "PUT" || method === "DELETE")
      return send(
        await saveApiCredential(
          store,
          projectId,
          await jsonBody(request),
          method === "DELETE",
        ),
      );
  }
  const secretMatch = path.match(
    /^\/api\/projects\/([a-f0-9-]+)\/credentials$/,
  );
  const loginMatch = path.match(
    /^\/api\/projects\/([a-f0-9-]{36})\/login-credentials$/,
  );
  if (loginMatch) {
    const projectId = loginMatch[1]!;
    if (method === "GET") {
      const rows = await store.projectRows(
        projectId,
        "SELECT 1 FROM lux_secrets WHERE owner=$1 AND project_id=$2::uuid AND name=$3",
        [LOGIN_CREDENTIAL],
      );
      return send({ configured: rows.length > 0 });
    }
    await store.get("project", projectId);
    if (method === "PUT")
      return send(await saveLogin(store, projectId, await jsonBody(request)));
    if (method === "DELETE") return send(await saveLogin(store, projectId));
  }
  if (secretMatch && method === "PUT") {
    const project = await store.get("project", secretMatch[1]!);
    const input = credentialSchema.parse(await jsonBody(request));
    ensure(
      (await store.projectAgents(project.id))
        .flatMap(
          (agent) =>
            agent.software?.credentials.map((item) =>
              softwareSecretName(item.variable),
            ) ?? [],
        )
        .includes(input.name),
      "Credential is not configured for this project.",
    );
    await store.query(
      "INSERT INTO lux_secrets VALUES($1,$2,$3,$4) ON CONFLICT(owner,project_id,name) DO UPDATE SET value=EXCLUDED.value",
      [
        owner,
        project.id,
        input.name,
        seal(input.value, `${owner}:${project.id}:${input.name}`),
      ],
    );
    return send({ saved: true });
  }
  const organizationMatch = path.match(
    /^\/api\/agents\/([a-f0-9-]+)\/organization$/,
  );
  if (organizationMatch && method === "POST") {
    const input = agentOrganizationSchema.parse(await jsonBody(request));
    return store.transaction(async () => {
      const agent = await store.get("agent", organizationMatch[1]!);
      if (input.action === "archive" && !agent.archivedAt)
        requireAutomationAuthority(store, agent.automationId);
      if (input.action === "restore" && agent.archivedAt) {
        await saveAutomationGrant(store, agent);
        requireSchedulePermission(access, { ...agent, archivedAt: undefined });
      }
      return send(await organizeAgent(store, agent.id, input));
    });
  }
  const copyMatch = path.match(/^\/api\/agents\/([a-f0-9-]+)\/copy$/);
  const patchMatch = path.match(/^\/api\/agents\/([a-f0-9-]+)$/);
  if ((copyMatch && method === "POST") || (patchMatch && method === "PATCH")) {
    const copying = Boolean(copyMatch);
    const input = copying
      ? agentCopySchema.parse(await jsonBody(request))
      : agentPatchSchema.parse(await jsonBody(request));
    return store.transaction(async () => {
      const source = await store.get("agent", (copyMatch || patchMatch)![1]!);
      ensure(
        !copying || (!source.regression && !source.nativeRegression),
        "Save another finding to create a regression check.",
      );
      const { start, ...patch } = input as z.infer<typeof agentCopySchema>;
      if (
        !copying &&
        patch.model &&
        patch.providerKeyId === undefined &&
        modelProvider(patch.model) !== modelProvider(source.model)
      )
        patch.providerKeyId = null;
      ensure(
        !start || !access || access.scopes.includes("run"),
        "Copying and starting an agent requires run permission.",
        403,
      );
      const data = agentSchema.parse({
        ...source,
        ...(copying
          ? {
              name: `${source.name} copy`.slice(0, 200),
              schedulePaymentMethod: undefined,
              intervalMinutes: 0,
              cronExpression: undefined,
              scheduleStartAt: undefined,
              scheduleEndAt: undefined,
              maxScheduledRuns: undefined,
              maxScheduledMinutes: undefined,
              maxScheduledCostCents: undefined,
            }
          : {}),
        // A branch belongs to the repository that the agent leaves.
        ...(patch.projectId && patch.projectId !== source.projectId
          ? { branch: undefined }
          : {}),
        ...patch,
      });
      const url = new URL(request.url);
      if (copying) url.pathname = url.pathname.replace(/\/[^/]+\/copy$/, "");
      const response = await hostedAPI(
        new Request(url, {
          method: copying ? "POST" : "PUT",
          headers: request.headers,
          body: JSON.stringify(data),
          signal: request.signal,
        }),
        owner,
        access,
        store,
        identity,
      );
      if (!copying || !start) return response;
      const { settingsAdvice: advice, ...agent } = await response.json();
      const started = await startManualRun(store, agent.id, runSource);
      return send(
        {
          agent,
          ...(started.kind === "started"
            ? { run: withoutPrompts(started.run) }
            : { queuedStart: queuedStartView(agent.id, started.queuedStart) }),
          ...(advice ? { settingsAdvice: advice } : {}),
        },
        201,
      );
    });
  }
  const queuedStartMatch = path.match(
    /^\/api\/agents\/([a-f0-9-]+)\/queued-start$/,
  )?.[1];
  if (queuedStartMatch && method === "DELETE") {
    const agent = await cancelQueuedStart(store, queuedStartMatch);
    return send({ agentId: agent.id, queued: false });
  }
  const queuedStartWaitId = path.match(
    /^\/api\/agents\/([a-f0-9-]{36})\/queued-start\/wait$/,
  )?.[1];
  if (queuedStartWaitId && method === "GET") {
    const { requestedAt } = queuedStartWaitQuery.parse(operationQuery(request));
    return send(
      await waitForChange({ ...waiter, everyMs: 5000 }, () =>
        queuedStartWait(store, queuedStartWaitId, requestedAt),
      ),
    );
  }
  const agentMatch = path.match(/^\/api\/agents(?:\/([a-f0-9-]+)(\/runs)?)?$/);
  if (agentMatch) {
    const id = agentMatch[1];
    if (id && agentMatch[2] && method === "POST") {
      const input = runStartSchema.parse(
        request.body ? await jsonBody(request, 256) : {},
      );
      const started = await startManualRun(
        store,
        id,
        runSource,
        input.paymentMethod,
        { id: input.providerKeyId, revision: input.providerKeyRevision },
        input.fixPreference,
      );
      const advice = await adviceFor(await store.get("agent", id));
      return started.kind === "started"
        ? send({ ...withoutPrompts(started.run), ...advice }, 201)
        : send({ ...queuedStartView(id, started.queuedStart), ...advice }, 202);
    }
    if (
      (!id && method === "POST") ||
      (id && !agentMatch[2] && method === "PUT")
    ) {
      const body = agentSchema.parse(await jsonBody(request));
      const input = id ? body : await withDefaultModel(store, body);
      if (!input.connectorId) requireAvailableExecution(input.execution);
      await requireAgentExecution(store, input);
      const existing = id ? await store.get("agent", id) : undefined;
      if (!id) {
        requireSchedulePayment(input);
        await requirePayableModel(store, input);
      }
      if (access && input.software) {
        ensure(
          isCatalogPlan(input.software) ||
            (existing?.software &&
              isDeepStrictEqual(existing.software, input.software)),
          "Software plans require approval in the signed-in Lux workspace.",
          403,
        );
      }
      requireSchedulePermission(
        access,
        existing?.archivedAt
          ? { ...input, archivedAt: existing.archivedAt }
          : input,
      );
      return store.transaction(async () => {
        if (id) {
          const current = await store.get("agent", id);
          const expected = request.headers.get("if-match");
          const currentOrigin = expected
            ? (await store.get("project", current.projectId)).origin
            : "";
          ensure(
            !expected ||
              expected === `"${agentSettingsRevision(current, currentOrigin)}"`,
            "These settings changed. Review the target and limits again.",
            412,
          );
          const saved = await saveModelSettings(store, current, input);
          if (saved) return sendAgent(saved);
        }
        validateSchedule(input);
        const times = editedScheduleTime(
          id ? await store.get("agent", id) : undefined,
          input,
        );
        ensure(
          !scheduleEnabled(input) ||
            // Its last time can still be waiting for a start.
            !("nextRunAt" in times) ||
            initialScheduleTime(input),
          "This schedule has no future run.",
        );
        guardLuxTestSchedule(await store.active(), input);
        const project = await store.get("project", input.projectId);
        await validateTestAgent(store, input);
        validateAgentProject(input, project);
        if (input.providerKeyId)
          await selectedProviderKey(
            store,
            modelProvider(input.model),
            input.providerKeyId,
          );
        let before: (Agent & { project: Project }) | undefined;
        if (id) {
          const current = await store.get("agent", id);
          const moved = current.projectId !== input.projectId;
          before = {
            ...current,
            project: moved
              ? await store.get("project", current.projectId)
              : project,
          };
          const expected = request.headers.get("if-match");
          ensure(
            !expected ||
              expected ===
                `"${agentSettingsRevision(current, before.project.origin)}"`,
            "These settings changed. Review the target and limits again.",
            412,
          );
          protectRegression(current, input);
          requireSchedulePermission(access, current);
          requireHostedPolicy({ ...input, regression: current.regression });
        } else requireHostedPolicy(input);
        const data = {
          ...input,
          // A branch belongs to the repository that the agent leaves.
          ...(before && before.projectId !== input.projectId
            ? { branch: input.branch }
            : {}),
          // The verification time limit has its own endpoint, and the settings
          // editor does not send it, so a PUT that omits it keeps it.
          providerKeyId: input.providerKeyId ?? undefined,
          inputFiles: input.inputFiles,
          apiCredentials: input.apiCredentials,
          execution: input.execution,
          model: input.model,
          systemPrompt: input.systemPrompt,
          additionalOrigins: input.additionalOrigins,
          connectorId: input.connectorId,
          software: input.software,
          cronExpression: input.cronExpression,
          scheduleStartAt: input.scheduleStartAt,
          scheduleEndAt: input.scheduleEndAt,
          maxScheduledRuns: input.maxScheduledRuns,
          maxScheduledMinutes: input.maxScheduledMinutes,
          maxScheduledCostCents: input.maxScheduledCostCents,
          scheduleDisabledReason: undefined,
          ...times,
        };
        const agents = await store.projectAgents(project.id);
        return sendAgent(
          before
            ? await store.update(
                "agent",
                before.id,
                editedAgent(
                  data,
                  project,
                  before,
                  agents.filter((item) => item.id !== before.id),
                ),
              )
            : await store.insert(
                "agent",
                repositoryAgent(data, project, agents),
              ),
          id ? 200 : 201,
        );
      });
    }
  }
  const preflightMatch = path.match(/^\/api\/agents\/([a-f0-9-]+)\/preflight$/);
  if (preflightMatch && method === "POST") {
    const input = runStartSchema.parse(
      request.body ? await jsonBody(request, 256) : {},
    );
    const paymentMethod = input.paymentMethod ?? "customer_key";
    const policyAgent = await store.get("agent", preflightMatch[1]!);
    const policyProject = await store.get("project", policyAgent.projectId);
    let projectCapacity: string | undefined;
    try {
      await requireWorkspaceRunPolicy(
        store,
        policyAgent,
        policyProject,
        currentWorkspaceRequest()?.role,
      );
      await requireProjectAllowance(
        store,
        policyAgent.projectId,
        policyAgent.maxMinutes + 10,
      );
    } catch (error) {
      if (error instanceof AdmissionCapacityError)
        projectCapacity = error.message;
      else {
        if (!(error instanceof UserError)) throw error;
        return send({
          agent: policyAgent,
          project: policyProject,
          checks: [
            {
              label: "Workspace policy",
              status: "fail",
              detail: error.message,
            },
          ],
          ready: false,
        });
      }
    }
    await requireAgentExecution(store, policyAgent, policyProject, true);
    const result = await preflight(
      store,
      preflightMatch[1]!,
      async (project, names) => {
        const saved = await store.query(
          "SELECT name FROM lux_secrets WHERE owner=$1 AND project_id=$2 AND name=ANY($3)",
          [owner, project.id, names],
        );
        return saved.rowCount === new Set(names).size;
      },
      {
        hostedServer: true,
        saved: { agent: policyAgent, project: policyProject },
      },
    );
    ensure(
      result.agent.execution !== "local_worker" ||
        !result.agent.software?.clis?.length,
      "Selected CLIs require hosted execution.",
      409,
    );
    if (
      result.agent.apiCredentials?.length ||
      result.project.mcps.some((connection) => connection.apiToken)
    ) {
      let tokenError = "";
      try {
        await runApiTokens(store, result.project, result.agent);
      } catch (error) {
        if (!(error instanceof UserError)) throw error;
        tokenError = error.message;
      }
      result.checks.push({
        label: "API tokens",
        status: tokenError ? "fail" : "pass",
        detail: tokenError || "Selected API tokens are ready.",
      });
    }
    if (result.agent.inputFiles?.length) {
      let fileError =
        result.agent.execution === "local_worker"
          ? "Uploaded files require OpenAI-hosted execution."
          : "";
      try {
        await requireSelectedInputFiles(
          store,
          result.project.id,
          result.agent.inputFiles,
        );
      } catch (error) {
        logFailure("A launch check could not read the selected files", error);
        fileError =
          "A selected file was removed. Update the agent's selection.";
      }
      result.checks.push({
        label: "Files",
        status: fileError ? "fail" : "pass",
        detail: fileError || "Selected files are available.",
      });
    }
    if (projectCapacity)
      result.checks.push({
        label: "Project capacity",
        status: "warning",
        detail: `${projectCapacity} This request will wait for a slot.`,
      });
    const selectedProvider = modelProvider(result.agent.model);
    const keyChoice = input.providerKeyId ?? result.agent.providerKeyId;
    const creditReason =
      paymentMethod === "prepaid"
        ? creditUnavailableReason(result.agent.model)
        : undefined;
    const openaiKey =
      paymentMethod === "prepaid"
        ? {
            configured: !creditReason,
            validated: !creditReason,
            id: "default",
            name: "Lux credits",
            revision: undefined,
          }
        : await storedProviderKey(store, selectedProvider, keyChoice);
    let modelError = "";
    if (openaiKey.configured && openaiKey.validated) {
      try {
        await checkModelAccess(
          store,
          runModel(result.agent.model),
          paymentMethod,
          openaiKey.id,
          openaiKey.revision,
        );
      } catch (error) {
        modelError =
          error instanceof Error
            ? error.message
            : "Model access is unavailable.";
      }
    }
    result.checks.unshift({
      label: `${PROVIDERS[selectedProvider]} access`,
      status:
        openaiKey.configured && openaiKey.validated && !modelError
          ? "pass"
          : "fail",
      detail:
        modelError ||
        (openaiKey.configured && openaiKey.validated
          ? `${MODELS[runModel(result.agent.model)].name} is ready.`
          : creditReason
            ? creditReason
            : `${PROVIDERS[selectedProvider]} billing key "${openaiKey.id}" is unavailable. Choose a saved, validated key in account settings.`),
    });
    if (paymentMethod === "prepaid" && !creditReason) {
      const balance = await availableCreditMicros(store);
      const needed = (result.agent.maxCostCents || 0) * 10000;
      result.checks.push({
        label: "Credits",
        status: balance >= needed ? "pass" : "fail",
        detail:
          balance >= needed
            ? `This run holds $${(needed / 1e6).toFixed(2)} of your $${(balance / 1e6).toFixed(2)} in credits. Lux refunds what it doesn't use.`
            : `This run needs $${(needed / 1e6).toFixed(2)} in credits. You have $${(balance / 1e6).toFixed(2)}. Buy credits or lower the cost limit.`,
      });
    }
    result.checks.unshift(hostedServiceCheck());
    const [
      ledger,
      committedCents,
      shared,
      platformCents,
      hosted,
      advice,
      keys,
    ] = await Promise.all([
      usageLedger(store),
      monthlyCommittedCents(store, owner),
      platformLimits(store),
      monthlyCommittedCents(store, PLATFORM_OWNER),
      result.agent.execution === "local_worker" ? 0 : hostedRunCount(store),
      adviceFor(result.agent),
      providerKeyCatalog(store),
    ]);
    const { activeRuns } = ledger;
    const reservation = result.agent.maxCostCents || 0;
    const spendingLeft = platformCents + reservation <= shared.monthlyCents;
    const placeFree =
      result.agent.execution === "local_worker" ||
      hosted < shared.concurrentRuns;
    result.checks.push({
      label: "Account allowance",
      status:
        committedCents + reservation > ledger.monthlyCents
          ? "fail"
          : activeRuns >= ledger.concurrentRuns
            ? "warning"
            : "pass",
      detail: `${centsText(ledger.usedCents)} spent and ${centsText(ledger.reservedCents)} held of your ${centsText(ledger.monthlyCents)} monthly limit. This run holds up to ${centsText(reservation)}. ${activeRuns} of ${ledger.concurrentRuns} concurrent run slots are in use.`,
    });
    result.checks.push({
      label: "Platform capacity",
      status: !spendingLeft ? "fail" : placeFree ? "pass" : "warning",
      detail: !spendingLeft
        ? "Lux has reached its spending limit for this month, so this run can't start."
        : placeFree
          ? "Lux has room for this run."
          : "Lux is running as many hosted runs as it can. This run may have to wait.",
    });
    if (advice.settingsAdvice) {
      const { lines, recommended } = describeAdvice(
        result.agent,
        advice.settingsAdvice,
      );
      result.checks.push({
        label: "Run settings",
        status: "warning",
        detail: `${lines.join(" ")} ${recommended}.`,
      });
    }
    return send({
      ...advice,
      fixRule: effectiveFixRule(policyProject.repairSettings, policyAgent.id),
      ready:
        result.ready && !result.checks.some((check) => check.status === "fail"),
      model: runModel(result.agent.model),
      billingAccount: {
        id: openaiKey.id,
        revision: openaiKey.revision,
        name: openaiKey.name,
        provider: selectedProvider,
        keys: keys.keys.filter((k) => k.provider === selectedProvider),
      },
      checks: result.checks,
      reservation: {
        cents: reservation,
        maxCostCents: result.agent.maxCostCents || 0,
        remainingAfterRun: Math.max(
          0,
          ledger.monthlyCents - committedCents - reservation,
        ),
      },
    });
  }
  const groupingId = path.match(
    /^\/api\/findings\/([a-f0-9-]{36})\/group$/,
  )?.[1];
  if (groupingId && method === "PUT") {
    const workspace = await storeForFindingMember(
      store,
      owner,
      userId,
      groupingId,
    );
    const input = groupingSchema.parse(await jsonBody(request));
    return send(
      await asQueueMember(workspace, userId, () =>
        groupFinding(workspace, groupingId, input),
      ),
    );
  }
  const findingMatch = path.match(
    /^\/api\/findings\/([a-f0-9-]+)\/(attachments|report)$/,
  );
  if (findingMatch) {
    if (method === "PUT" && findingMatch[2] === "attachments")
      return send(
        await saveAttachments(store, findingMatch[1]!, await jsonBody(request)),
      );
    if (method === "GET" && findingMatch[2] === "report")
      return Response.json(await findingReport(store, findingMatch[1]!), {
        headers: {
          "Cache-Control": "no-store",
          "Content-Disposition": `attachment; filename="finding-${findingMatch[1]}.json"`,
        },
      });
  }
  const screenshotMatch = path.match(
    /^\/api\/evidence\/([a-f0-9-]+)\/screenshot$/,
  );
  if (screenshotMatch && method === "GET")
    return screenshotResponse(store, screenshotMatch[1]!, request);
  const generatedFile = path.match(/^\/api\/evidence\/([a-f0-9-]{36})\/file$/);
  if (generatedFile && method === "GET")
    return send(await readGeneratedFile(store, generatedFile[1]!));
  const generatedFiles = path.match(/^\/api\/runs\/([a-f0-9-]{36})\/files$/);
  if (generatedFiles && method === "GET")
    return send(await listGeneratedFiles(store, generatedFiles[1]!));
  const evidenceMatch = path.match(/^\/api\/evidence\/([a-f0-9-]+)$/);
  if (evidenceMatch && method === "GET")
    return send(evidenceDetail(await store.get("evidence", evidenceMatch[1]!)));
  const runWaitId = path.match(/^\/api\/runs\/([a-f0-9-]{36})\/wait$/)?.[1];
  if (runWaitId && method === "GET")
    return send(
      await waitForChange({ ...waiter, everyMs: 5000 }, () =>
        runWait(store, runWaitId),
      ),
    );
  const runMatch = path.match(
    /^\/api\/runs\/([a-f0-9-]+)(?:\/(control|export|continue|budget|cost|revision|trace|logs|diagnostics))?$/,
  );
  if (runMatch) {
    const id = runMatch[1]!;
    if (runMatch[2] === "revision" && method === "GET") {
      const { state, revision } = await runRevision(store, owner, id);
      return send({ state, revision });
    }
    // Parse before reading, so a bad cursor costs no record reads.
    const { after, view } =
      !runMatch[2] && method === "GET"
        ? runDetailQuery.parse(operationQuery(request))
        : {};
    // Detail carries the revision read before its records, so a change that
    // lands during the read shows up as a newer revision on the next poll.
    const detailRevision =
      !runMatch[2] && method === "GET" && !view
        ? await runRevision(store, owner, id)
        : undefined;
    // The log shows only what the run saved. Those reads refuse a missing run.
    if (runMatch[2] === "logs" && method === "GET") {
      const { runLogPage } = await import("./run-logs.ts");
      const [evidence, findings] = await Promise.all([
        store.forRun("evidence", id, false),
        store.forRun("finding", id),
      ]);
      return send(runLogPage(evidence, findings, operationQuery(request)));
    }
    const run = await store.get("run", id);
    if (runMatch[2] === "diagnostics" && method === "GET")
      return send(await readRunDiagnostics(store, run));
    if (runMatch[2] === "trace" && method === "GET") {
      const { traceExport } = await import("./traces.ts");
      const summaries = (await store.forRun("evidence", id, false)).filter(
        (item) => item.trace && !item.trace.fragmentOf,
      );
      const records = [];
      for (let offset = 0; offset < summaries.length; offset += 20)
        records.push(
          ...(await Promise.all(
            summaries
              .slice(offset, offset + 20)
              .map((item) => store.hydrate(item)),
          )),
        );
      return new Response(JSON.stringify(traceExport(run, records)), {
        headers: {
          "Content-Type": "application/json",
          "Cache-Control": "no-store",
          "Content-Disposition": `attachment; filename="lux-trace-${id}.json"`,
        },
      });
    }
    if (runMatch[2] === "continue" && method === "POST")
      return send(
        withoutPrompts(await continueRun(store, id, await jsonBody(request))),
        201,
      );
    if (runMatch[2] === "budget" && method === "POST")
      return send(
        withoutPrompts(
          await changeRunBudget(store, id, await jsonBody(request)),
        ),
      );
    if (runMatch[2] === "control" && method === "POST") {
      const data = runControlSchema.parse(await jsonBody(request));
      return send(
        withoutPrompts(await command(store, id, data.command, data.message)),
      );
    }
    if (runMatch[2] === "cost" && method === "GET")
      return send(await runCost(store, run));
    // The run's findings, each with the result of its later fix checks.
    const withResolutions = async (findings: Finding[]) => {
      const roots = [...new Set(findings.map((f) => f.duplicateOf || f.id))];
      const history = await store.findingHistory(
        run.snapshot.project.id,
        roots,
      );
      return findingResolutions(history.findings, history.runs).filter(
        (f) => f.runId === id,
      );
    };
    if (view === "results") {
      const [findings, evidence, expired] = await Promise.all([
        store.forRun("finding", id).then(withResolutions),
        store.forRun("evidence", id, false, { trace: false }),
        evidenceExpired(store, id),
      ]);
      return send({
        run: withoutPrompts(run),
        findings,
        evidence: evidence.map(evidenceSummary),
        evidenceExpired: expired,
      });
    }
    if (method === "GET") {
      const exporting = runMatch[2] === "export";
      const savedFindings = store.forRun("finding", id);
      const saved = Promise.all([
        runCost(store, run),
        after
          ? runRecordsSince(store, id, after)
          : Promise.all([
              store.forRun("event", id),
              store.forRun("evidence", id, false),
            ]).then(([events, evidence]) => ({ events, evidence })),
        savedFindings,
        store.forRun("resource", id),
      ]).then(([cost, records, findings, resources]) => ({
        cost,
        ...records,
        findings,
        resources,
      }));
      // Everything starts at once. Only the results of fix checks need another
      // read first: the run's own findings.
      const [
        { cost, events: savedEvents, evidence, resources },
        diagnostics,
        resolvedFindings,
        coverage,
        threadUrl,
      ] = await Promise.all([
        saved,
        readRunDiagnostics(store, run, saved),
        savedFindings.then(withResolutions),
        store.forRun("coverage", id),
        exporting ? null : discordRunThreadUrl(store, id),
      ]);
      const events = displayActivity(savedEvents, evidence);
      const worker = diagnostics.worker
        ? {
            state: diagnostics.worker.state,
            error: diagnostics.worker.error,
            expires_at: diagnostics.worker.expiresAt,
            heartbeat_at: diagnostics.worker.heartbeatAt,
          }
        : null;
      const sessionsStarted = diagnostics.sessions.total;
      if (exporting) {
        async function* parts() {
          yield (
            JSON.stringify({
              run,
              events,
              findings: resolvedFindings,
              coverage,
              resources,
              worker,
              sessionsStarted,
              cost,
              diagnostics,
            }).slice(0, -1) + ',"evidence":['
          );
          for (let i = 0; i < evidence.length; i += 20) {
            const chunk = await Promise.all(
              evidence.slice(i, i + 20).map((e) => store.hydrate(e)),
            );
            yield (
              (i ? "," : "") + chunk.map((e) => JSON.stringify(e)).join(",")
            );
          }
          yield "]}";
        }
        const iterator = parts(),
          encoder = new TextEncoder();
        return new Response(
          new ReadableStream({
            async pull(controller) {
              try {
                const item = await iterator.next();
                if (item.done) controller.close();
                else controller.enqueue(encoder.encode(item.value));
              } catch (error) {
                controller.error(error);
              }
            },
            async cancel() {
              await iterator.return();
            },
          }),
          {
            headers: {
              "Content-Type": "application/json",
              "Cache-Control": "no-store",
              "Content-Disposition": `attachment; filename="lux-${id}.json"`,
            },
          },
        );
      }
      return send(
        await runDetailSince(
          {
            revision: detailRevision?.revision,
            worker,
            sessionsStarted,
            cost,
            threadUrl,
            diagnostics,
            evidenceExpired: detailRevision?.evidenceExpired ?? false,
            run,
            events,
            evidence: evidence.map(evidenceSummary),
            findings: resolvedFindings,
            coverage,
            resources,
          },
          after,
        ),
      );
    }
  }
  throw new UserError("Route not found.", 404);
}
