import { requireProjectAccessIdle } from "./project-access.ts";
import { createHash } from "node:crypto";
import { isIP } from "node:net";
import * as z from "zod";
import { ensure } from "./domain.ts";
import {
  sealRecord as sealApiCredential,
  openRecord as openApiCredential,
} from "./secrets.ts";
import type { PostgresStore } from "./postgres.ts";
import type { Agent, Project } from "./domain.ts";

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
      URL.canParse(`https://${value}`) &&
      new URL(`https://${value}`).hostname === value &&
      (isIP(value) === 4 ||
        value
          .split(".")
          .every((part) =>
            /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(part),
          )),
    "Use an exact API hostname, such as api.github.com.",
  );
// Hosted runs reach only public names. Loopback, private-network names and IP
// addresses are for a local project, which a local worker can reach.
export function isPublicApiHost(value: string) {
  return (
    !isIP(value) &&
    value.includes(".") &&
    !value.endsWith(".localhost") &&
    !value.endsWith(".local")
  );
}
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
export {
  sealRecord as sealApiCredential,
  openRecord as openApiCredential,
} from "./secrets.ts";
const secretName = (name: string) => `api:${name}`;
export type ApiCredential = z.infer<typeof apiCredentialSchema>;
// The tokens a run receives: the ones the agent selected, which Lux adds to
// requests for their hosts, and the ones its selected tool connections use.
export async function runApiTokens(
  store: PostgresStore,
  project: Pick<Project, "id" | "mcps">,
  agent: Pick<Agent, "apiCredentials" | "mcpTools" | "execution">,
) {
  const selected = agent.apiCredentials ?? [];
  const connections = project.mcps.filter(
    (connection) =>
      connection.apiToken &&
      connection.tools.some((tool) =>
        agent.mcpTools.includes(`${connection.name}/${tool}`),
      ),
  );
  const names = [
    ...new Set([
      ...selected,
      ...connections.map((connection) => connection.apiToken!),
    ]),
  ];
  const tokens = names.length
    ? await readApiCredentials(store, project.id, names)
    : [];
  const saved = new Map(tokens.map((token) => [token.name, token]));
  for (const name of selected)
    ensure(
      saved.has(name),
      "A selected API token was removed. Update the agent's selection.",
      409,
    );
  const claimed = new Map<string, string>();
  for (const name of selected)
    for (const value of saved.get(name)!.hosts) {
      const other = claimed.get(value);
      ensure(
        !other,
        `API tokens "${other}" and "${name}" both list ${value}. Select one of them.`,
        409,
      );
      claimed.set(value, name);
    }
  if ((agent.execution ?? "openai_hosted") === "openai_hosted")
    for (const name of selected)
      ensure(
        saved.get(name)!.hosts.some(isPublicApiHost),
        `API token "${name}" only lists local hosts. Use Local worker execution to send it.`,
        409,
      );
  for (const connection of connections) {
    const token = saved.get(connection.apiToken!);
    ensure(
      token,
      `Save the API token "${connection.apiToken}" for the ${connection.name} connection.`,
      409,
    );
    const value = new URL(connection.url).hostname;
    ensure(
      token.hosts.includes(value),
      `API token "${token.name}" does not list ${value}, the host of the ${connection.name} connection.`,
      409,
    );
  }
  return {
    tokens,
    selected: selected.map((name) => saved.get(name)!),
    connections: Object.fromEntries(
      connections.map((connection) => [
        connection.name,
        saved.get(connection.apiToken!)!,
      ]),
    ),
  };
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
    const project = await store.get("project", projectId);
    ensure(
      remove ||
        project.allowLocal ||
        apiCredentialSchema.parse(data).hosts.every(isPublicApiHost),
      "Local hosts and IP addresses need a project with local network access.",
    );
    await requireProjectAccessIdle(store, projectId);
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
