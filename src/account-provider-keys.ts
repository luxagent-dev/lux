import { APIError } from "openai";
import Anthropic from "@anthropic-ai/sdk";
import { AgentsAPI } from "./provider.ts";
import {
  storedProviderKey,
  selectedProviderKey,
  writeProviderKey,
  providerKeyCatalog,
  savedProviderKeySchema,
  providerKeyChoiceSchema,
} from "./provider-key-storage.ts";
import { requireProviderKeyFree } from "./provider-key-changes.ts";
import * as z from "zod";
import { GoogleAgentsAPI, memoryGoogleJournal } from "./google-provider.ts";
import { AnthropicAgentsAPI } from "./anthropic-provider.ts";
import { PROVIDERS, type ProviderId } from "./models.ts";
import { requireAccountNotDeleted } from "./account-status.ts";
import { ensure, UserError } from "./domain.ts";
import { unseal } from "./secrets.ts";
import { allSettled } from "./settled.ts";
import type { PostgresStore } from "./postgres.ts";
export const providerKeySchema = z
  .object({ apiKey: z.string().trim().min(1).max(512) })
  .strict();
export const providerIdSchema = z.enum(["anthropic", "google"]);
export async function providerKeyStatus(
  store: PostgresStore,
  provider: ProviderId,
  id?: string,
) {
  const key = await storedProviderKey(store, provider, id);
  return {
    configured: key.configured,
    validated: key.validated,
    updatedAt: key.updatedAt,
  };
}
export async function providerKey(
  store: PostgresStore,
  provider: ProviderId,
  cleanup = false,
  id?: string,
  revision?: number,
) {
  return (await selectedProviderKey(store, provider, id, cleanup, revision))
    .apiKey;
}
// Preserve the manual validation response. Automatic checks can distinguish
// a temporary model access limit from a rejected key without logging its cause.
export class ModelAccessThrottle extends UserError {}

export async function validateProviderKey(
  provider: ProviderId,
  key: string,
  model?: string,
) {
  if (provider === "openai") {
    ensure(
      /^sk-(?!admin-)[A-Za-z0-9_-]{7,}$/.test(key),
      "Use a valid OpenAI project key, not an administrator key.",
      422,
    );
  }
  // The model and the agent access don't depend on each other. What is wrong with
  // the model is reported first.
  try {
    if (provider === "openai") {
      await new AgentsAPI(key, 10000).client.models.list();
      return;
    }
    if (provider === "google") {
      const api = new GoogleAgentsAPI(key, memoryGoogleJournal(), 10000);
      await allSettled([
        api.request(
          model ? "/models/" + encodeURIComponent(model) : "/models?pageSize=1",
        ),
        api.request("/environments?page_size=1"),
      ]);
      return;
    }
    const api = new AnthropicAgentsAPI(key, 10000);
    await allSettled([
      model
        ? api.anthropic.models.retrieve(model)
        : api.anthropic.models.list({ limit: 1 }),
      api.anthropic.beta.sessions.list({ limit: 1 }),
    ]);
  } catch (error) {
    if (provider === "openai") {
      if (error instanceof APIError && [401, 403].includes(error.status || 0))
        throw new UserError(
          "Your OpenAI key was rejected. Check the key and account permissions.",
          422,
        );
      throw new UserError(
        "OpenAI could not validate this key. Try again later.",
        502,
      );
    }
    const throttled =
      model &&
      ((error instanceof APIError &&
        error.status === 429 &&
        error.code === "google_rate_limited") ||
        (error instanceof Anthropic.APIError &&
          error.status === 429 &&
          error.type === "rate_limit_error" &&
          (!error.errorCode ||
            error.errorCode === "ramp_limit_exceeded" ||
            error.errorCode === "rate_limit_exceeded")));
    const Refusal = throttled ? ModelAccessThrottle : UserError;
    throw new Refusal(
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
  const replaceable = async () => {
    await requireAccountNotDeleted(store);
    const current = await storedProviderKey(store, provider);
    await requireProviderKeyFree(
      store,
      provider,
      current.value
        ? unseal(current.value, `${store.owner}:${provider}`)
        : null,
      key,
      current.id,
    );
    return current;
  };
  // The provider can be slow, so ask before holding the account.
  if (key) {
    await replaceable();
    await validateProviderKey(provider, key);
  }
  return store.transaction(async () => {
    const current = await replaceable();
    await writeProviderKey(store, provider, current.id, key, current.name);
    return providerKeyStatus(store, provider);
  });
}
export async function changeSavedProviderKey(
  store: PostgresStore,
  input: unknown,
  remove = false,
) {
  const data = remove ? undefined : savedProviderKeySchema.parse(input);
  const body = data || providerKeyChoiceSchema.parse(input);
  const key = remove ? null : data?.apiKey;
  // Undefined means only the name changes.
  const changeable = async () => {
    await requireAccountNotDeleted(store);
    const current = await storedProviderKey(store, body.provider, body.id);
    if (data?.createOnly) {
      ensure(
        body.id !== "default" && !current.configured,
        "This key alias already exists or is reserved. Choose another alias.",
        409,
      );
      ensure(data.apiKey, "Provide an API key to create a billing key.");
    }
    if (remove || key)
      await requireProviderKeyFree(
        store,
        body.provider,
        current.value
          ? unseal(current.value, `${store.owner}:${body.provider}`)
          : null,
        key ?? null,
        body.id,
      );
    return current;
  };
  // The provider can be slow, so ask before holding the account.
  if (key) {
    await changeable();
    await validateProviderKey(body.provider, key);
  }
  return store.transaction(async () => {
    const current = await changeable();
    if (!remove && !key) {
      ensure(
        current.configured,
        "This billing key is unavailable. Add a key before renaming it.",
        409,
      );
      if (body.id === "default")
        await store.query(
          "INSERT INTO lux_provider_key_defaults(owner,provider,key_id,legacy_name) VALUES($1,$2,'default',$3) ON CONFLICT(owner,provider) DO UPDATE SET legacy_name=EXCLUDED.legacy_name",
          [store.owner, body.provider, data!.name],
        );
      else
        await store.query(
          "UPDATE lux_saved_provider_keys SET name=$4,updated_at=now() WHERE owner=$1 AND provider=$2 AND id=$3",
          [store.owner, body.provider, body.id, data!.name],
        );
    } else {
      const hadKeys = (await providerKeyCatalog(store)).keys.some(
        (k) => k.provider === body.provider,
      );
      await writeProviderKey(
        store,
        body.provider,
        body.id,
        key ?? null,
        "name" in body ? body.name : current.name,
      );
      if (key && !hadKeys)
        await store.query(
          "INSERT INTO lux_provider_key_defaults(owner,provider,key_id) VALUES($1,$2,$3) ON CONFLICT(owner,provider) DO UPDATE SET key_id=EXCLUDED.key_id",
          [store.owner, body.provider, body.id],
        );
    }
    return providerKeyCatalog(store);
  });
}
export async function setDefaultProviderKey(
  store: PostgresStore,
  input: unknown,
) {
  const body = providerKeyChoiceSchema.parse(input);
  return store.transaction(async () => {
    await requireAccountNotDeleted(store);
    await selectedProviderKey(store, body.provider, body.id);
    await store.query(
      "INSERT INTO lux_provider_key_defaults(owner,provider,key_id) VALUES($1,$2,$3) ON CONFLICT(owner,provider) DO UPDATE SET key_id=EXCLUDED.key_id",
      [store.owner, body.provider, body.id],
    );
    return providerKeyCatalog(store);
  });
}
