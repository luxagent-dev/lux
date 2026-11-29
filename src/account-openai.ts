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
import { seal, unseal } from "./secrets.ts";
import { MODEL, UserError, ensure } from "./domain.ts";
import type { Run, PaymentMethod } from "./domain.ts";
import { runBillingMode, selectedPaymentMethod } from "./prepaid.ts";
import { removeFindingTeamMember } from "./finding-queue.ts";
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
  const row = (
    await store.query(
      "SELECT value IS NOT NULL AS configured,validated,updated_at,deleted_at FROM lux_openai_keys WHERE owner=$1",
      [store.owner],
    )
  ).rows[0];
  return {
    configured: !!row?.configured && !row?.deleted_at,
    validated: !!row?.validated && !row?.deleted_at,
    updatedAt: row?.updated_at || null,
    model: MODEL,
  };
}
export async function accountProvider(
  store: PostgresStore,
  cleanup = false,
  run?: Run,
  paymentMethod?: PaymentMethod,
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
              run,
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
  if (provider !== "openai") {
    const key = await providerKey(store, provider, cleanup);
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
    api.budgetCents =
      run?.continuation?.maxCostCents ||
      run?.snapshot.agent.maxCostCents ||
      100;
    return traced(api);
  }
  if (
    run
      ? runBillingMode(run) === "prepaid"
      : selectedPaymentMethod(paymentMethod) === "prepaid"
  ) {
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
  const row = (
    await store.query(
      "SELECT value,validated,deleted_at FROM lux_openai_keys WHERE owner=$1",
      [store.owner],
    )
  ).rows[0];
  if (!row?.value || (!cleanup && (!row.validated || row.deleted_at)))
    throw new OpenAIKeyError(
      "openai_key_required",
      "Save your own OpenAI key in account settings before starting a run.",
      409,
    );
  return traced(
    new AgentsAPI(
      unseal(row.value, `${store.owner}:openai`),
      cleanup ? 10000 : 30000,
    ),
  );
}
export async function checkModelAccess(
  store: PostgresStore,
  model: string,
  paymentMethod?: PaymentMethod,
) {
  const provider = modelProvider(model);
  if (provider !== "openai")
    return validateProviderKey(
      provider,
      await providerKey(store, provider),
      model,
    );
  const api = await accountProvider(store, false, undefined, paymentMethod);
  try {
    await api.client.models.retrieve(model);
  } catch (error) {
    throw providerError(error, true, model);
  }
}

async function requireIdle(store: PostgresStore) {
  const jobs = await store.query(
    "SELECT 1 FROM lux_jobs WHERE owner=$1 AND state<>'retired' LIMIT 1",
    [store.owner],
  );
  const sessions = await store.query(
    "SELECT 1 FROM lux_sessions WHERE owner=$1 AND NOT closed LIMIT 1",
    [store.owner],
  );
  ensure(
    !jobs.rowCount && !sessions.rowCount && !(await store.active()).length,
    "Stop all runs and wait for worker cleanup before changing your OpenAI key.",
    409,
  );
}
export async function saveOpenAIKey(store: PostgresStore, input: unknown) {
  const { apiKey } = openAIKeySchema.parse(input);
  if (!/^sk-(?!admin-)[A-Za-z0-9_-]{7,}$/.test(apiKey))
    throw new OpenAIKeyError(
      "openai_key_invalid",
      "Use a valid OpenAI project key, not an administrator key.",
      422,
    );
  return store.transaction(async () => {
    ensure(
      !(
        await store.query(
          "SELECT 1 FROM lux_openai_keys WHERE owner=$1 AND deleted_at IS NOT NULL",
          [store.owner],
        )
      ).rowCount,
      "Account is deleted.",
      403,
    );
    await requireIdle(store);
    try {
      await new AgentsAPI(apiKey, 10000).client.models.retrieve(MODEL);
    } catch (error) {
      throw providerError(error, true);
    }
    await store.query(
      "INSERT INTO lux_openai_keys(owner,value,validated) VALUES($1,$2,true) ON CONFLICT(owner) DO UPDATE SET value=EXCLUDED.value,validated=true,updated_at=now()",
      [store.owner, seal(apiKey, `${store.owner}:openai`)],
    );
    return openaiKeyStatus(store);
  });
}
export async function deleteOpenAIKey(store: PostgresStore) {
  return store.transaction(async () => {
    await requireIdle(store);
    await store.query(
      "UPDATE lux_openai_keys SET value=NULL,validated=false,updated_at=now() WHERE owner=$1",
      [store.owner],
    );
    return openaiKeyStatus(store);
  });
}
export async function eraseDeletedAccountKey(store: PostgresStore) {
  return store.transaction(async () => {
    const deleted = await store.query(
      "SELECT 1 FROM lux_openai_keys WHERE owner=$1 AND deleted_at IS NOT NULL",
      [store.owner],
    );
    if (!deleted.rowCount) return;
    // Record retry progress even while a remote cleanup remains uncertain.
    await store.query(
      "UPDATE lux_openai_keys SET updated_at=now() WHERE owner=$1",
      [store.owner],
    );
    const pending = await store.query(
      `SELECT 1 WHERE
      EXISTS(SELECT 1 FROM lux_jobs WHERE owner=$1 AND state<>'retired')
      OR EXISTS(SELECT 1 FROM lux_provider_resources WHERE owner=$1 AND NOT closed)
      OR EXISTS(SELECT 1 FROM lux_sessions WHERE owner=$1 AND NOT closed)
      OR EXISTS(SELECT 1 FROM lux_records WHERE owner=$1 AND kind='run' AND data->'apiVault' IS NOT NULL AND data#>>'{apiVault,state}'<>'deleted')
      OR EXISTS(SELECT 1 FROM lux_records WHERE owner=$1 AND kind='resource' AND data->>'state' IS DISTINCT FROM 'complete')
      OR EXISTS(SELECT 1 FROM lux_records WHERE owner=$1 AND kind='run' AND data->>'uncertainWrite'='true')
      OR EXISTS(SELECT 1 FROM lux_records WHERE owner=$1 AND kind='run' AND (
        data->>'sessionCreating'='true'
        OR (${NATIVE_RUN_SQL} AND data->>'state' NOT IN ('completed','stopped','failed') AND NOT(data->>'state'='blocked' AND data->>'completedAt' IS NOT NULL))
        OR EXISTS(SELECT 1 FROM jsonb_array_elements_text(jsonb_build_array(data->>'sessionId',data->>'explorerSessionId') || COALESCE(data->'verifierSessionIds','[]'::jsonb)) s(id) WHERE s.id IS NOT NULL AND NOT EXISTS(SELECT 1 FROM lux_sessions tracked WHERE tracked.owner=$1 AND tracked.run_id=lux_records.id AND tracked.session_id=s.id AND tracked.closed))
      ))`,
      [store.owner],
    );
    if (pending.rowCount) return;
    await store.query(
      "UPDATE lux_openai_keys SET value=NULL,validated=false WHERE owner=$1",
      [store.owner],
    );
    for (const table of [
      "lux_secrets",
      "lux_files",
      "lux_github_installations",
      "lux_trace_secrets",
      "lux_provider_keys",
      "lux_google_journal",
      "lux_provider_resources",
      "lux_webhooks",
      "lux_linear_connections",
    ])
      await store.query(`DELETE FROM ${table} WHERE owner=$1`, [store.owner]);
  });
}
export async function requestAccountDeletion(store: PostgresStore) {
  const userId = store.owner.startsWith("clerk:")
    ? store.owner.slice(6)
    : store.owner;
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
    await store.query(
      "UPDATE lux_records SET data=(data-'nextRunAt'-'cronExpression') || '{\"intervalMinutes\":0}'::jsonb WHERE owner=$1 AND kind='agent'",
      [store.owner],
    );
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
    await store.query(
      "UPDATE lux_customer_tokens SET revoked_at=COALESCE(revoked_at,now()) WHERE owner=$1",
      [store.owner],
    );
    await store.query("DELETE FROM lux_webhook_deliveries WHERE owner=$1", [
      store.owner,
    ]);
    await store.query("DELETE FROM lux_launch_defaults WHERE owner=$1", [
      store.owner,
    ]);
    await store.query("DELETE FROM lux_cost_alerts WHERE owner=$1", [
      store.owner,
    ]);
    await store.query("DELETE FROM lux_webhooks WHERE owner=$1", [store.owner]);
    await store.query("DELETE FROM lux_linear_links WHERE owner=$1", [
      store.owner,
    ]);
    await store.query("DELETE FROM lux_linear_connections WHERE owner=$1", [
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
  for (const owner of memberOf) {
    await removeFindingTeamMember(
      new PostgresStore(owner, store.pool),
      userId,
      userId,
    );
  }
}
