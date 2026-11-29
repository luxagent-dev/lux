import { z } from "zod";
import { GoogleAgentsAPI, memoryGoogleJournal } from "./google-provider.ts";
import { AnthropicAgentsAPI } from "./anthropic-provider.ts";
import { PROVIDERS, type ProviderId } from "./models.ts";
import { ensure, UserError } from "./domain.ts";
import { seal, unseal } from "./secrets.ts";
import type { PostgresStore } from "./postgres.ts";
export const providerKeySchema = z
  .object({ apiKey: z.string().trim().min(1).max(512) })
  .strict();
export const providerIdSchema = z.enum(["anthropic", "google"]);
export async function providerKeyStatus(
  store: PostgresStore,
  provider: ProviderId,
) {
  const row = (
    await store.query(
      "SELECT value IS NOT NULL AS configured,validated,updated_at FROM lux_provider_keys WHERE owner=$1 AND provider=$2",
      [store.owner, provider],
    )
  ).rows[0];
  return {
    configured: !!row?.configured,
    validated: !!row?.validated,
    updatedAt: row?.updated_at || null,
  };
}
export async function providerKey(
  store: PostgresStore,
  provider: ProviderId,
  cleanup = false,
) {
  const row = (
    await store.query(
      "SELECT value,validated FROM lux_provider_keys WHERE owner=$1 AND provider=$2",
      [store.owner, provider],
    )
  ).rows[0];
  ensure(
    row?.value && (cleanup || row.validated),
    `Save your ${PROVIDERS[provider]} key in account settings before starting a run.`,
    409,
  );
  return unseal(row.value, `${store.owner}:${provider}`);
}
export async function validateProviderKey(
  provider: ProviderId,
  key: string,
  model = provider === "google" ? "gemini-4-hydrogen" : "claude-sonnet-5-5",
) {
  try {
    if (provider === "google") {
      const api = new GoogleAgentsAPI(key, memoryGoogleJournal(), 10000);
      await api.request("/models/" + encodeURIComponent(model));
      await api.request("/environments?page_size=1");
      return;
    }
    const api = new AnthropicAgentsAPI(key, 10000);
    await api.anthropic.models.retrieve(model);
    await api.anthropic.beta.sessions.list({ limit: 1 });
  } catch {
    throw new UserError(
      `${PROVIDERS[provider]} rejected the key or managed-agent access. Check the key and account permissions.`,
      422,
    );
  }
}
export async function changeProviderKey(
  store: PostgresStore,
  provider: ProviderId,
  input: unknown,
  remove = false,
) {
  const key = remove ? null : providerKeySchema.parse(input).apiKey;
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
    ensure(
      !(await store.active()).length &&
        !(
          await store.query(
            "SELECT 1 FROM lux_sessions WHERE owner=$1 AND NOT closed LIMIT 1",
            [store.owner],
          )
        ).rowCount &&
        !(
          await store.query(
            "SELECT 1 FROM lux_jobs WHERE owner=$1 AND state<>'retired' LIMIT 1",
            [store.owner],
          )
        ).rowCount,
      "Stop runs and wait for cleanup before changing provider keys.",
      409,
    );
    if (key) await validateProviderKey(provider, key);
    await store.query(
      "INSERT INTO lux_provider_keys(owner,provider,value,validated) VALUES($1,$2,$3,$4) ON CONFLICT(owner,provider) DO UPDATE SET value=EXCLUDED.value,validated=EXCLUDED.validated,updated_at=now()",
      [
        store.owner,
        provider,
        key ? seal(key, `${store.owner}:${provider}`) : null,
        !!key,
      ],
    );
    return providerKeyStatus(store, provider);
  });
}
