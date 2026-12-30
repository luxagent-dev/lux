import { providerKeyIdSchema } from "./provider-key-inputs.ts";
export {
  providerKeyIdSchema,
  savedProviderKeySchema,
  providerKeyChoiceSchema,
} from "./provider-key-inputs.ts";
import { ensure, UserError } from "./domain.ts";
import { PROVIDERS, type ProviderId } from "./models.ts";
import type { PostgresStore } from "./postgres.ts";
import { seal, unseal } from "./secrets.ts";
export class ProviderKeyRequiredError extends UserError {
  readonly code: string;
  readonly refused: boolean;
  constructor(provider: ProviderId, id: string, refused = false) {
    super(
      `${PROVIDERS[provider]} billing key "${id}" is unavailable. Choose a saved, validated key in account settings.`,
      409,
    );
    this.refused = refused;
    this.code = `${provider}_key_required`;
  }
}
export type SavedProviderKey = {
  provider: ProviderId;
  id: string;
  name: string;
  configured: boolean;
  validated: boolean;
  updatedAt: string | null;
  isDefault: boolean;
};
export async function defaultProviderKeyId(
  store: PostgresStore,
  provider: ProviderId,
) {
  return (
    (
      await store.query(
        "SELECT key_id FROM lux_provider_key_defaults WHERE owner=$1 AND provider=$2",
        [store.owner, provider],
      )
    ).rows[0]?.key_id || "default"
  );
}
export async function storedProviderKey(
  store: PostgresStore,
  provider: ProviderId,
  id?: string | null,
) {
  const keyId = id ?? (await defaultProviderKeyId(store, provider));
  providerKeyIdSchema.parse(keyId);
  const row =
    keyId !== "default"
      ? (
          await store.query(
            "SELECT value,validated,updated_at,name,revision FROM lux_saved_provider_keys WHERE owner=$1 AND provider=$2 AND id=$3",
            [store.owner, provider, keyId],
          )
        ).rows[0]
      : provider === "openai"
        ? (
            await store.query(
              "SELECT k.value,k.validated,k.updated_at,k.deleted_at,k.revision,d.legacy_name AS name FROM lux_openai_keys k LEFT JOIN lux_provider_key_defaults d ON d.owner=k.owner AND d.provider='openai' WHERE k.owner=$1",
              [store.owner],
            )
          ).rows[0]
        : (
            await store.query(
              "SELECT k.value,k.validated,k.updated_at,k.revision,d.legacy_name AS name FROM lux_provider_keys k LEFT JOIN lux_provider_key_defaults d ON d.owner=k.owner AND d.provider=k.provider WHERE k.owner=$1 AND k.provider=$2",
              [store.owner, provider],
            )
          ).rows[0];
  return {
    provider,
    id: keyId,
    name: row?.name || "Default",
    revision: row ? (row.revision ?? 1) : 0,
    value: row?.value as string | null | undefined,
    configured: !!row?.value && !row?.deleted_at,
    validated: !!row?.validated && !row?.deleted_at,
    updatedAt: row?.updated_at || null,
  };
}
export async function selectedProviderKey(
  store: PostgresStore,
  provider: ProviderId,
  id?: string | null,
  cleanup = false,
  expectedRevision?: number,
) {
  const key = await storedProviderKey(store, provider, id);
  if (!key.value || (!cleanup && (!key.configured || !key.validated)))
    throw new ProviderKeyRequiredError(
      provider,
      key.id,
      key.configured && !key.validated,
    );
  ensure(
    expectedRevision === undefined || expectedRevision === key.revision,
    "This billing key changed. Review the current key and start a new run.",
    409,
  );
  return { ...key, apiKey: unseal(key.value, `${store.owner}:${provider}`) };
}
export async function providerKeyCatalog(store: PostgresStore) {
  const keys = await providerKeyMetadata(store);
  return { keys: keys.map(({ revision: _revision, ...key }) => key) };
}

export async function providerKeyMetadata(store: PostgresStore) {
  const rows = await store.query(
    `WITH keys AS (
    SELECT 'openai'::text provider,'default'::text id,NULL::text name,validated,updated_at,revision FROM lux_openai_keys WHERE owner=$1 AND value IS NOT NULL AND deleted_at IS NULL
    UNION ALL SELECT provider,'default',NULL,validated,updated_at,revision FROM lux_provider_keys WHERE owner=$1 AND value IS NOT NULL
    UNION ALL SELECT provider,id,name,validated,updated_at,revision FROM lux_saved_provider_keys WHERE owner=$1 AND value IS NOT NULL
  ) SELECT k.provider,k.id,CASE WHEN k.id='default' THEN COALESCE(d.legacy_name,'Default') ELSE k.name END AS name,k.validated,k.updated_at,k.revision,k.id=COALESCE(d.key_id,'default') AS is_default FROM keys k LEFT JOIN lux_provider_key_defaults d ON d.owner=$1 AND d.provider=k.provider ORDER BY k.provider,name,k.id`,
    [store.owner],
  );
  return rows.rows.map((row): SavedProviderKey & { revision: number } => ({
    provider: row.provider,
    id: row.id,
    name: row.name,
    revision: row.revision,
    configured: true,
    validated: row.validated,
    updatedAt: row.updated_at,
    isDefault: row.is_default,
  }));
}
// Status of the key a provider uses by default, read from the catalog.
export function defaultKeyStatus(
  keys: SavedProviderKey[],
  provider: ProviderId,
) {
  const key = keys.find((item) => item.provider === provider && item.isDefault);
  return {
    configured: !!key,
    validated: !!key?.validated,
    updatedAt: key?.updatedAt ?? null,
  };
}
// Caller holds the account transaction. The built-in slot preserves pre-migration
// records and runs; all additional identities use the same encrypted key contract.
export async function writeProviderKey(
  store: PostgresStore,
  provider: ProviderId,
  id: string,
  key: string | null,
  name?: string,
) {
  const current = await storedProviderKey(store, provider, id);
  const unchanged = current.value
    ? unseal(current.value, `${store.owner}:${provider}`) === key
    : !key;
  const revision = current.revision + (unchanged ? 0 : 1);
  const value = key ? seal(key, `${store.owner}:${provider}`) : null;
  if (id !== "default")
    await store.query(
      "INSERT INTO lux_saved_provider_keys(owner,provider,id,name,value,validated,revision) VALUES($1,$2,$3,$4,$5,$6,$7) ON CONFLICT(owner,provider,id) DO UPDATE SET name=EXCLUDED.name,value=EXCLUDED.value,validated=EXCLUDED.validated,revision=EXCLUDED.revision,updated_at=now()",
      [store.owner, provider, id, name || id, value, !!key, revision],
    );
  else if (provider === "openai")
    await store.query(
      "INSERT INTO lux_openai_keys(owner,value,validated,revision) VALUES($1,$2,$3,$4) ON CONFLICT(owner) DO UPDATE SET value=EXCLUDED.value,validated=EXCLUDED.validated,revision=EXCLUDED.revision,updated_at=now()",
      [store.owner, value, !!key, revision],
    );
  else
    await store.query(
      "INSERT INTO lux_provider_keys(owner,provider,value,validated,revision) VALUES($1,$2,$3,$4,$5) ON CONFLICT(owner,provider) DO UPDATE SET value=EXCLUDED.value,validated=EXCLUDED.validated,revision=EXCLUDED.revision,updated_at=now()",
      [store.owner, provider, value, !!key, revision],
    );
  if (id === "default" && name)
    await store.query(
      "INSERT INTO lux_provider_key_defaults(owner,provider,key_id,legacy_name) VALUES($1,$2,'default',$3) ON CONFLICT(owner,provider) DO UPDATE SET legacy_name=EXCLUDED.legacy_name",
      [store.owner, provider, name],
    );
}
export async function invalidateProviderKey(
  store: PostgresStore,
  provider: ProviderId,
  id = "default",
  expectedRevision?: number,
) {
  if (id !== "default")
    await store.query(
      "UPDATE lux_saved_provider_keys SET validated=false WHERE owner=$1 AND provider=$2 AND id=$3 AND ($4::int IS NULL OR revision=$4)",
      [store.owner, provider, id, expectedRevision],
    );
  else if (provider === "openai")
    await store.query(
      "UPDATE lux_openai_keys SET validated=false WHERE owner=$1 AND ($2::int IS NULL OR revision=$2)",
      [store.owner, expectedRevision],
    );
  else
    await store.query(
      "UPDATE lux_provider_keys SET validated=false WHERE owner=$1 AND provider=$2 AND ($3::int IS NULL OR revision=$3)",
      [store.owner, provider, expectedRevision],
    );
}
