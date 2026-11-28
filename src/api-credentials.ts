import { createHash } from "node:crypto";
import { isIP } from "node:net";
import { z } from "zod";
import { ensure } from "./domain.ts";
import { seal, unseal, encryptionKeys } from "./secrets.ts";
import type { PostgresStore } from "./postgres.ts";

export const apiCredentialName = z
  .string()
  .trim()
  .regex(/^[A-Za-z0-9][A-Za-z0-9 _-]{0,79}$/);
const host = z
  .string()
  .trim()
  .toLowerCase()
  .max(253)
  .refine(
    (value) =>
      !isIP(value) &&
      URL.canParse(`https://${value}`) &&
      new URL(`https://${value}`).hostname === value &&
      !isIP(new URL(`https://${value}`).hostname) &&
      value.includes(".") &&
      !value.endsWith(".localhost") &&
      !value.endsWith(".local") &&
      value
        .split(".")
        .every((part) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(part)),
    "Use an exact public API hostname, such as api.github.com.",
  );
export const apiCredentialSchema = z
  .object({
    name: apiCredentialName,
    value: z
      .string()
      .min(1)
      .max(12000)
      .refine(
        (value) => !/[\r\n\0]/.test(value),
        "Use a single-line API token.",
      ),
    hosts: z
      .array(host)
      .min(1)
      .max(10)
      .refine(
        (values) => new Set(values).size === values.length,
        "Use each host once.",
      ),
  })
  .strict();
export const apiCredentialDeleteSchema = z
  .object({ name: apiCredentialName })
  .strict();
export type ApiCredentialMetadata = {
  name: string;
  hosts: string[];
  variable: string;
};
export const apiCredentialVariable = (name: string) =>
  `LUX_TARGET_API_${createHash("sha256").update(name).digest("hex").slice(0, 16).toUpperCase()}`;
const keyId = (value: Buffer) =>
  createHash("sha256").update(value).digest("hex").slice(0, 16);
export function sealApiCredential(value: string, context: string) {
  const key = encryptionKeys()[0]!;
  return `lux1.${keyId(key)}.${seal(value, context, key)}`;
}
export function openApiCredential(value: string, context: string) {
  const parts = value.split(".");
  ensure(
    parts.length === 3 &&
      parts[0] === "lux1" &&
      /^[a-f0-9]{16}$/.test(parts[1]!),
    "Invalid credential encryption format.",
    503,
  );
  const keys = encryptionKeys();
  const key = keys.find((key) => key.length === 32 && keyId(key) === parts[1]);
  ensure(key, "Credential encryption key is unavailable.", 503);
  return unseal(parts[2]!, context, key);
}
const secretName = (name: string) => `api:${name}`;
export async function requireSelectedApiCredentials(
  store: PostgresStore,
  projectId: string,
  names: string[] = [],
) {
  if (!names.length) return;
  const saved = await store.query(
    "SELECT name FROM lux_secrets WHERE owner=$1 AND project_id=$2 AND name=ANY($3)",
    [store.owner, projectId, names.map(secretName)],
  );
  ensure(
    saved.rowCount === names.length,
    "A selected API token was removed. Update the agent's selection.",
    409,
  );
}
export async function readApiCredentials(
  store: PostgresStore,
  projectId: string,
  names?: string[],
) {
  await store.get("project", projectId);
  const rows = await store.query(
    "SELECT name,value FROM lux_secrets WHERE owner=$1 AND project_id=$2 AND name LIKE 'api:%' AND ($3::text[] IS NULL OR name=ANY($3)) ORDER BY name",
    [store.owner, projectId, names ? names.map(secretName) : null],
  );
  return rows.rows.map((row) =>
    apiCredentialSchema.parse(
      JSON.parse(
        openApiCredential(row.value, `${store.owner}:${projectId}:${row.name}`),
      ),
    ),
  );
}
export async function listApiCredentials(
  store: PostgresStore,
  projectId: string,
): Promise<ApiCredentialMetadata[]> {
  return (await readApiCredentials(store, projectId)).map(
    ({ name, hosts }) => ({
      name,
      hosts,
      variable: apiCredentialVariable(name),
    }),
  );
}
export async function saveApiCredential(
  store: PostgresStore,
  projectId: string,
  input: unknown,
  remove = false,
) {
  const data = remove
    ? apiCredentialDeleteSchema.parse(input)
    : apiCredentialSchema.parse(input);
  return store.transaction(async () => {
    await store.get("project", projectId);
    const active = await store.query(
      `SELECT 1 FROM lux_records r WHERE r.owner=$1 AND r.kind='run' AND r.data#>>'{snapshot,project,id}'=$2 AND (
      r.data->>'state' IN ('queued','running','verifying','pausing','paused','stopping','cleaning')
      OR (r.data->>'state'='blocked' AND r.data->>'completedAt' IS NULL)
      OR (r.data->'apiVault' IS NOT NULL AND r.data#>>'{apiVault,state}' <> 'deleted')
      OR EXISTS(SELECT 1 FROM lux_sessions s WHERE s.owner=r.owner AND s.run_id=r.id AND NOT s.closed)
      OR EXISTS(SELECT 1 FROM lux_jobs j WHERE j.owner=r.owner AND j.run_id=r.id AND j.state<>'retired')
    ) LIMIT 1`,
      [store.owner, projectId],
    );
    ensure(
      !active.rowCount,
      "Stop project runs and finish cleanup before changing API tokens.",
      409,
    );
    const credentials = remove
      ? []
      : await listApiCredentials(store, projectId);
    ensure(
      remove ||
        credentials.some((item) => item.name === data.name) ||
        credentials.length < 10,
      "A project can store at most 10 API tokens.",
      409,
    );
    const name = secretName(data.name);
    if (remove)
      await store.query(
        "DELETE FROM lux_secrets WHERE owner=$1 AND project_id=$2 AND name=$3",
        [store.owner, projectId, name],
      );
    else
      await store.query(
        "INSERT INTO lux_secrets(owner,project_id,name,value) VALUES($1,$2,$3,$4) ON CONFLICT(owner,project_id,name) DO UPDATE SET value=EXCLUDED.value",
        [
          store.owner,
          projectId,
          name,
          sealApiCredential(
            JSON.stringify(data),
            `${store.owner}:${projectId}:${name}`,
          ),
        ],
      );
    return remove
      ? { configured: false }
      : {
          name: data.name,
          hosts: apiCredentialSchema.parse(data).hosts,
          variable: apiCredentialVariable(data.name),
        };
  });
}
export async function reencryptApiCredentials(store: PostgresStore) {
  return store.transaction(async () => {
    const rows = await store.query(
      "SELECT project_id,name,value FROM lux_secrets WHERE owner=$1 AND name LIKE 'api:%'",
      [store.owner],
    );
    for (const row of rows.rows) {
      const context = `${store.owner}:${row.project_id}:${row.name}`;
      await store.query(
        "UPDATE lux_secrets SET value=$4 WHERE owner=$1 AND project_id=$2 AND name=$3",
        [
          store.owner,
          row.project_id,
          row.name,
          sealApiCredential(openApiCredential(row.value, context), context),
        ],
      );
    }
    return { rotated: rows.rowCount };
  });
}
