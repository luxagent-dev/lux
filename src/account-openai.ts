import { reportReserveCents, reportsFindings } from "./run-limits.ts";
import { memberId } from "./identity.ts";
import { endDeletedOperator } from "./operator-access.ts";
import {
  cancelInvitationsTo,
  personAddresses,
} from "./administrator-access.ts";
import {
  storedProviderKey,
  selectedProviderKey,
  writeProviderKey,
} from "./provider-key-storage.ts";
import { requireProviderKeyFree } from "./provider-key-changes.ts";
import { GoogleAgentsAPI } from "./google-provider.ts";
import { postgresGoogleJournal } from "./google-journal.ts";
import { AnthropicAgentsAPI } from "./anthropic-provider.ts";
import { modelProvider, PROVIDERS } from "./models.ts";
import { providerKey, validateProviderKey } from "./account-provider-keys.ts";
import { APIError } from "openai";
import { NATIVE_RUN_SQL } from "./native-execution.ts";
import { openAIKeySchema } from "./customer-inputs.ts";
import { PostgresStore } from "./postgres.ts";
import { AgentsAPI } from "./provider.ts";
import { FundedAPI } from "./funded-provider.ts";
import { unseal } from "./secrets.ts";
import { requireAccountNotDeleted } from "./account-status.ts";
import { MODEL, UserError, ensure } from "./domain.ts";
import type { Run, PaymentMethod } from "./domain.ts";
import {
  hostedCreditKey,
  providerBudgetCents,
  runBillingMode,
} from "./prepaid.ts";
import { memberAddresses, removeFindingTeamMember } from "./finding-queue.ts";
import { projectRepository } from "./repository-address.ts";
import {
  captureSessionTrace,
  captureProviderDiagnostics,
  modelTraceSecrets,
} from "./traces.ts";
import { modelEstimate, recordModelUsage } from "./costs.ts";

export class OpenAIKeyError extends UserError {
  code: string;
  constructor(code: string, message: string, status: number) {
    super(message, status);
    this.code = code;
  }
}
export function providerError(
  error: unknown,
  modelLookup = false,
  model: string = MODEL,
) {
  const provider = modelProvider(model);
  const label = PROVIDERS[provider];
  if (error instanceof OpenAIKeyError) return error;
  if (error instanceof APIError) {
    if (error.status === 401)
      return new OpenAIKeyError(
        `${provider}_key_invalid`,
        `Your ${label} key was rejected. Check the key in account settings.`,
        422,
      );
    if (
      error.status === 403 ||
      error.code === "model_not_found" ||
      (modelLookup && error.status === 404)
    )
      return new OpenAIKeyError(
        `${provider}_model_unavailable`,
        `${label} access is unavailable for ${model}.`,
        422,
      );
    if (error.code === "insufficient_quota")
      return new OpenAIKeyError(
        `${provider}_quota_reached`,
        `Your ${label} account has no available quota. Check its billing limits.`,
        429,
      );
    if (error.status === 429)
      return new OpenAIKeyError(
        `${provider}_rate_limited`,
        `Your ${label} request limit was reached. Try again later.`,
        429,
      );
  }
  return new OpenAIKeyError(
    `${provider}_provider_unavailable`,
    `${label} could not complete the request. Try again later.`,
    502,
  );
}
export async function openaiKeyStatus(
  store: PostgresStore,
  paymentMethod: PaymentMethod = "customer_key",
) {
  if (paymentMethod === "prepaid")
    return {
      configured: !!process.env.OPENAI_API_KEY,
      validated: !!process.env.OPENAI_API_KEY,
      updatedAt: null,
      model: MODEL,
    };
  const key = await storedProviderKey(store, "openai");
  return {
    configured: key.configured,
    validated: key.validated,
    updatedAt: key.updatedAt,
    model: MODEL,
  };
}
export async function accountProvider(
  store: PostgresStore,
  cleanup = false,
  run?: Run,
  paymentMethod?: PaymentMethod,
  providerKeyId?: string,
  providerKeyRevision?: number,
) {
  function traced(api: AgentsAPI) {
    if (run)
      api.observe = async (session, final) => {
        try {
          const owned = (
            await store.query(
              "SELECT phase,attempt_id FROM lux_sessions WHERE owner=$1 AND run_id=$2 AND session_id=$3",
              [store.owner, run.id, session.id],
            )
          ).rows[0];
          ensure(owned, "Trace session is outside this run.", 403);
          if (final && runBillingMode(run) === "prepaid") {
            ensure(
              ["idle", "failed"].includes(session.status) &&
                modelEstimate(session.usage, run.billing?.modelPrice),
              "Final session usage is unavailable. Keep the session for billing reconciliation.",
              409,
            );
            const attempt = owned.attempt_id || run.sessionAttempt;
            ensure(attempt, "Session billing attempt is unavailable.", 409);
            await recordModelUsage(
              store,
              run,
              attempt,
              session.id,
              "__session__",
              session.status,
              session.usage,
              owned.phase || run.phase,
            );
          }
          const secrets = await modelTraceSecrets(store, run, api.apiKey);
          const complete = await captureSessionTrace(
            store,
            { ...run, phase: owned.phase || run.phase },
            api,
            session,
            secrets,
          );
          if (final)
            ensure(
              complete,
              "Trace capture is still in progress. Session cleanup will try again.",
              409,
            );
          if (final)
            await captureProviderDiagnostics(
              store,
              // The report can add blockers after this provider was created.
              await store.get("run", run.id),
              api,
              session.id,
              secrets,
            );
          if ((await store.get("run", run.id)).traceError)
            await store.update("run", run.id, { traceError: undefined });
        } catch (error) {
          // Cancel paid model work even when trace storage or reads fail. Keep
          // the session open so cleanup can retry capture without data loss.
          if (!["idle", "failed"].includes(session.status))
            // Best-effort cancellation; session may already be finished.
            await api.cancel(session.id).catch(() => {});
          const message =
            "Trace capture needs another attempt. Model cancellation was requested; session cleanup is pending.";
          if ((await store.get("run", run.id)).traceError !== message)
            await store.update("run", run.id, { traceError: message });
          throw error;
        }
      };
    return api;
  }
  const provider = modelProvider(run?.model);
  const prepaid = run
    ? runBillingMode(run) === "prepaid"
    : paymentMethod === "prepaid";
  if (provider !== "openai") {
    const key = prepaid
      ? creditKey(provider)
      : await providerKey(
          store,
          provider,
          cleanup,
          run ? run.providerKeyId || "default" : providerKeyId,
          run ? run.providerKeyRevision || 1 : providerKeyRevision,
        );
    const api =
      provider === "google"
        ? new GoogleAgentsAPI(
            key,
            postgresGoogleJournal(store),
            cleanup ? 10000 : 30000,
          )
        : new AnthropicAgentsAPI(key, cleanup ? 10000 : 30000);
    if (run?.sessionAttempt)
      api.resources = {
        remember: async (kind, id) => {
          await store.query(
            "INSERT INTO lux_provider_resources(owner,run_id,attempt_id,kind,resource_id) VALUES($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING",
            [store.owner, run.id, run.sessionAttempt, kind, id],
          );
        },
        pending: async () =>
          (
            await store.query(
              "SELECT kind,resource_id AS id FROM lux_provider_resources WHERE owner=$1 AND run_id=$2 AND attempt_id=$3 AND NOT closed",
              [store.owner, run.id, run.sessionAttempt],
            )
          ).rows,
        closed: async (id) => {
          await store.query(
            "UPDATE lux_provider_resources SET closed=true WHERE owner=$1 AND run_id=$2 AND resource_id=$3",
            [store.owner, run.id, id],
          );
        },
      };
    const limit =
      run?.continuation?.maxCostCents ||
      run?.prepaidBudgetCents ||
      run?.snapshot.agent.maxCostCents ||
      100;
    api.budgetCents = prepaid ? providerBudgetCents(limit) : limit;
    if (run && api.supportsBudgetResume && reportsFindings(run))
      api.reportReserveCents = reportReserveCents(api.budgetCents);
    // Repositories, software and MCP tests may have no web page to begin with.
    api.openStartPage = Boolean(
      run &&
      reportsFindings(run) &&
      !projectRepository(run.snapshot.project) &&
      !run.snapshot.agent.software &&
      !run.snapshot.agent.mcpTools.length,
    );
    return traced(api);
  }
  // New credit runs use Anthropic. Earlier OpenAI credit runs keep Lux's
  // OpenAI key so cleanup and settlement can finish.
  if (run && prepaid) {
    ensure(
      process.env.OPENAI_API_KEY,
      "OpenAI service key is unavailable.",
      503,
    );
    // Version 2 sessions must finish with the provider that owns their saved IDs.
    if (run?.billing?.usageVersion === 2) return new FundedAPI(store, run);
    return traced(
      new AgentsAPI(process.env.OPENAI_API_KEY, cleanup ? 10000 : 30000),
    );
  }
  const key = await selectedProviderKey(
    store,
    "openai",
    run ? run.providerKeyId || "default" : providerKeyId,
    cleanup,
    run ? run.providerKeyRevision || 1 : providerKeyRevision,
  );
  return traced(new AgentsAPI(key.apiKey, cleanup ? 10000 : 30000));
}
function creditKey(provider: string) {
  const key = hostedCreditKey(provider);
  ensure(
    key,
    `Lux ${PROVIDERS[provider as keyof typeof PROVIDERS] || provider} access is unavailable.`,
    503,
  );
  return key;
}
export async function checkModelAccess(
  store: PostgresStore,
  model: string,
  paymentMethod?: PaymentMethod,
  providerKeyId?: string,
  revision?: number,
) {
  const provider = modelProvider(model);
  if (provider !== "openai")
    return validateProviderKey(
      provider,
      paymentMethod === "prepaid"
        ? creditKey(provider)
        : await providerKey(store, provider, false, providerKeyId, revision),
      model,
    );
  const api = await accountProvider(
    store,
    false,
    undefined,
    paymentMethod,
    providerKeyId,
    revision,
  );
  try {
    await api.client.models.retrieve(model);
  } catch (error) {
    throw providerError(error, true, model);
  }
}

async function requireOpenAIKeyFree(store: PostgresStore, next: string | null) {
  const current = await storedProviderKey(store, "openai");
  await requireProviderKeyFree(
    store,
    "openai",
    current.value ? unseal(current.value, `${store.owner}:openai`) : null,
    next,
    current.id,
  );
  return current;
}
export async function saveOpenAIKey(store: PostgresStore, input: unknown) {
  const { apiKey } = openAIKeySchema.parse(input);
  if (!/^sk-(?!admin-)[A-Za-z0-9_-]{7,}$/.test(apiKey))
    throw new OpenAIKeyError(
      "openai_key_invalid",
      "Use a valid OpenAI project key, not an administrator key.",
      422,
    );
  const replaceable = async () => {
    await requireAccountNotDeleted(store);
    return requireOpenAIKeyFree(store, apiKey);
  };
  // OpenAI can be slow, so ask before holding the account.
  await replaceable();
  try {
    await new AgentsAPI(apiKey, 10000).client.models.list();
  } catch (error) {
    throw providerError(error, true);
  }
  return store.transaction(async () => {
    const current = await replaceable();
    await writeProviderKey(store, "openai", current.id, apiKey, current.name);
    return openaiKeyStatus(store);
  });
}
export async function deleteOpenAIKey(store: PostgresStore) {
  return store.transaction(async () => {
    await requireAccountNotDeleted(store);
    const current = await requireOpenAIKeyFree(store, null);
    await writeProviderKey(store, "openai", current.id, null, current.name);
    return openaiKeyStatus(store);
  });
}
// A deleted account k can be erased once nothing that might still use its
// credentials is open.
const erasable = `k.deleted_at IS NOT NULL AND NOT (
  EXISTS(SELECT 1 FROM lux_jobs WHERE owner=k.owner AND state<>'retired')
  OR EXISTS(SELECT 1 FROM lux_provider_resources WHERE owner=k.owner AND NOT closed)
  OR EXISTS(SELECT 1 FROM lux_sessions WHERE owner=k.owner AND NOT closed)
  OR EXISTS(SELECT 1 FROM lux_records WHERE owner=k.owner AND kind='run' AND data->'apiVault' IS NOT NULL AND data#>>'{apiVault,state}'<>'deleted')
  OR EXISTS(SELECT 1 FROM lux_records WHERE owner=k.owner AND kind='resource' AND data->>'state' IS DISTINCT FROM 'complete')
  OR EXISTS(SELECT 1 FROM lux_records WHERE owner=k.owner AND kind='run' AND data->>'uncertainWrite'='true')
  OR EXISTS(SELECT 1 FROM lux_records WHERE owner=k.owner AND kind='run' AND (
    data->>'sessionCreating'='true'
    OR (${NATIVE_RUN_SQL} AND data->>'state' NOT IN ('completed','stopped','failed') AND NOT(data->>'state'='blocked' AND data->>'completedAt' IS NOT NULL))
    OR EXISTS(SELECT 1 FROM jsonb_array_elements_text(jsonb_build_array(data->>'sessionId',data->>'explorerSessionId') || COALESCE(data->'verifierSessionIds','[]'::jsonb)) s(id) WHERE s.id IS NOT NULL AND NOT EXISTS(SELECT 1 FROM lux_sessions tracked WHERE tracked.owner=k.owner AND tracked.run_id=lux_records.id AND tracked.session_id=s.id AND tracked.closed))
  )))`;
// Deleted accounts k that still have data to erase and are ready now. The
// dispatcher's due check and its selection use this, so an account whose
// cleanup is blocked is not retried every minute. What unblocks one is a
// customer write, which wakes the dispatcher, or dispatcher work, which keeps
// it awake.
export const ERASABLE_DELETED_ACCOUNT = `${erasable} AND (k.value IS NOT NULL
  OR EXISTS(SELECT 1 FROM lux_personal_profiles p WHERE p.owner=k.owner)
  OR EXISTS(SELECT 1 FROM lux_secrets s WHERE s.owner=k.owner)
  OR EXISTS(SELECT 1 FROM lux_files f WHERE f.owner=k.owner)
  OR EXISTS(SELECT 1 FROM lux_google_journal j WHERE j.owner=k.owner)
  OR EXISTS(SELECT 1 FROM lux_github_installations g WHERE g.owner=k.owner)
  OR EXISTS(SELECT 1 FROM lux_private_repositories r WHERE r.owner=k.owner)
  OR EXISTS(SELECT 1 FROM lux_private_code c WHERE c.owner=k.owner)
  OR EXISTS(SELECT 1 FROM lux_trace_secrets t WHERE t.owner=k.owner)
  OR EXISTS(SELECT 1 FROM lux_saved_provider_keys n WHERE n.owner=k.owner)
  OR EXISTS(SELECT 1 FROM lux_provider_keys p WHERE p.owner=k.owner))`;
export async function eraseDeletedAccountKey(store: PostgresStore) {
  return store.transaction(async () => {
    // Locks the account so a concurrent eraser waits for this one.
    const ready = await store.query(
      `SELECT 1 FROM lux_openai_keys k WHERE k.owner=$1 AND ${erasable} FOR UPDATE OF k`,
      [store.owner],
    );
    if (!ready.rowCount) return;
    await store.query(
      "UPDATE lux_openai_keys SET value=NULL,validated=false WHERE owner=$1",
      [store.owner],
    );
    for (const table of [
      "lux_personal_profiles",
      "lux_secrets",
      "lux_files",
      "lux_github_installations",
      "lux_private_repositories",
      "lux_private_code",
      "lux_trace_secrets",
      "lux_provider_keys",
      "lux_saved_provider_keys",
      "lux_provider_key_defaults",
      "lux_google_journal",
      "lux_provider_resources",
      "lux_webhooks",
      "lux_alert_recipients",
      "lux_support_access",
      "lux_support_reads",
      "lux_issue_activity",
      "lux_issue_deliveries",
      "lux_issue_routes",
      "lux_linear_connections",
      "lux_jira_connections",
    ])
      await store.query(`DELETE FROM ${table} WHERE owner=$1`, [store.owner]);
  });
}
export async function requestAccountDeletion(store: PostgresStore) {
  await endDeletedOperator(store);
  const userId = memberId(store.owner);
  const memberOf = (
    await store.query(
      "SELECT owner FROM lux_finding_team_members WHERE user_id=$1 AND owner<>$2",
      [userId, store.owner],
    )
  ).rows.map((row) => String(row.owner));
  await store.transaction(async () => {
    await store.query(
      "INSERT INTO lux_openai_keys(owner,deleted_at) VALUES($1,now()) ON CONFLICT(owner) DO UPDATE SET deleted_at=COALESCE(lux_openai_keys.deleted_at,now())",
      [store.owner],
    );
    await store.query("DELETE FROM lux_outcome_pulls WHERE owner=$1", [
      store.owner,
    ]);
    await store.query(
      "UPDATE lux_records SET data=(data-'nextRunAt'-'cronExpression') || '{\"intervalMinutes\":0}'::jsonb WHERE owner=$1 AND kind='agent'",
      [store.owner],
    );
    await store.query("DELETE FROM lux_schedule_waits WHERE owner=$1", [
      store.owner,
    ]);
    await store.query(
      "UPDATE lux_deployment_rules SET enabled=false WHERE owner=$1",
      [store.owner],
    );
    for (const run of await store.active()) {
      if (!["stopping", "cleaning"].includes(run.state))
        await store.update("run", run.id, {
          state: "stopping",
          stopReason: "Account deleted",
        });
    }
    await store.query(
      "UPDATE lux_jobs SET expires_at=now(),state=CASE WHEN state='blocked' THEN 'retiring' ELSE state END WHERE owner=$1 AND state<>'retired'",
      [store.owner],
    );
    await store.query(
      "UPDATE lux_agent_connections SET revoked_at=COALESCE(revoked_at,now()) WHERE owner=$1",
      [store.owner],
    );
    await store.query("DELETE FROM lux_connection_requests WHERE owner=$1", [
      store.owner,
    ]);
    await store.query(
      "UPDATE lux_customer_tokens SET revoked_at=COALESCE(revoked_at,now()) WHERE owner=$1",
      [store.owner],
    );
    await store.query("DELETE FROM lux_webhook_deliveries WHERE owner=$1", [
      store.owner,
    ]);
    // Runs are stopping, and deletion rejects new messages, so none remain.
    await store.query("DELETE FROM lux_commands WHERE owner=$1", [store.owner]);
    await store.query("DELETE FROM lux_launch_defaults WHERE owner=$1", [
      store.owner,
    ]);
    await store.query("DELETE FROM lux_cost_alerts WHERE owner=$1", [
      store.owner,
    ]);
    await store.query("DELETE FROM lux_webhooks WHERE owner=$1", [store.owner]);
    await store.query("DELETE FROM lux_support_access WHERE owner=$1", [
      store.owner,
    ]);
    await store.query("DELETE FROM lux_alert_recipients WHERE owner=$1", [
      store.owner,
    ]);
    await store.query(
      "DELETE FROM lux_linear_project_defaults WHERE owner=$1",
      [store.owner],
    );
    await store.query("DELETE FROM lux_linear_creations WHERE owner=$1", [
      store.owner,
    ]);
    await store.query("DELETE FROM lux_linear_links WHERE owner=$1", [
      store.owner,
    ]);
    await store.query("DELETE FROM lux_linear_connections WHERE owner=$1", [
      store.owner,
    ]);
    await store.query("DELETE FROM lux_jira_creations WHERE owner=$1", [
      store.owner,
    ]);
    await store.query("DELETE FROM lux_jira_links WHERE owner=$1", [
      store.owner,
    ]);
    await store.query("DELETE FROM lux_jira_connections WHERE owner=$1", [
      store.owner,
    ]);
    await store.query("DELETE FROM lux_finding_team_members WHERE owner=$1", [
      store.owner,
    ]);
    await store.query(
      "DELETE FROM lux_finding_team_invites WHERE owner=$1 OR created_by=$2",
      [store.owner, userId],
    );
    await store.query("DELETE FROM lux_finding_workspaces WHERE owner=$1", [
      store.owner,
    ]);
    await store.query(
      "DELETE FROM lux_finding_views WHERE owner=$1 OR user_id=$2",
      [store.owner, userId],
    );
    await store.query("DELETE FROM lux_finding_workflows WHERE owner=$1", [
      store.owner,
    ]);
    await store.query("DELETE FROM lux_finding_activity WHERE owner=$1", [
      store.owner,
    ]);
    await store.query(
      "DELETE FROM lux_finding_notifications WHERE owner=$1 OR recipient_user_id=$2",
      [store.owner, userId],
    );
    await eraseDeletedAccountKey(store);
  });
  // A shared queue can hold the only address for a company invitation.
  // Check each remaining membership before leaving those queues.
  if (!memberOf.length) return;
  let failure: Error | undefined;
  const attempt = async (step: () => Promise<unknown>) => {
    try {
      await step();
    } catch (error) {
      failure ??= error as Error;
    }
  };
  await attempt(async () => {
    const companies = await store.query(
      "SELECT owner FROM lux_workspace_members WHERE actor=$1 AND revoked_at IS NULL ORDER BY owner",
      [store.owner],
    );
    if (!companies.rowCount) return;
    const addresses = await personAddresses(store.owner);
    for (const { owner } of companies.rows) {
      await attempt(async () => {
        const company = new PostgresStore(owner, store.pool);
        await company.transaction(async () => {
          const active = await company.query(
            "SELECT 1 FROM lux_workspace_members WHERE owner=$1 AND actor=$2 AND revoked_at IS NULL",
            [owner, store.owner],
          );
          if (active.rowCount)
            await cancelInvitationsTo(company, store.owner, addresses, owner);
        });
      });
    }
  });
  const addresses = await memberAddresses(userId);
  for (const owner of memberOf)
    await attempt(() =>
      removeFindingTeamMember(
        new PostgresStore(owner, store.pool),
        userId,
        userId,
        addresses,
      ),
    );
  if (failure) throw failure;
}
