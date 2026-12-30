import { ensure } from "./domain.ts";
import type { Agent, Project } from "./domain.ts";
import type { PostgresStore } from "./postgres.ts";
import { WORKER_PROTOCOL } from "./worker-protocol.ts";
import { executionCheck } from "./execution-readiness.ts";
import type { ConnectorView } from "./connector-inputs.ts";
export const connectorHealthy = (row: {
  revoked_at: Date | string | null;
  protocol: string | null;
  image: string;
  reported_image: string | null;
  heartbeat_at: Date | string | null;
}) =>
  !row.revoked_at &&
  row.protocol === WORKER_PROTOCOL &&
  row.image === row.reported_image &&
  !!row.heartbeat_at &&
  new Date(row.heartbeat_at).getTime() > Date.now() - 120000;
export function connectorTargetOrigins(
  agent: Pick<Agent, "additionalOrigins" | "mcpTools">,
  project: Pick<Project, "origin"> & Partial<Pick<Project, "mcps">>,
) {
  return [
    ...new Set([
      project.origin,
      ...(agent.additionalOrigins || []),
      ...(project.mcps || [])
        .filter((connection) =>
          connection.tools.some((tool) =>
            agent.mcpTools.includes(`${connection.name}/${tool}`),
          ),
        )
        .map((connection) => new URL(connection.url).origin),
    ]),
  ];
}
export async function listConnectors(
  store: Pick<PostgresStore, "query" | "owner">,
): Promise<ConnectorView[]> {
  if (!store.owner.startsWith("workspace:")) return [];
  const rows = (
    await store.query(
      "SELECT * FROM lux_connectors WHERE owner=$1 ORDER BY revoked_at NULLS FIRST,created_at,id LIMIT 100",
      [store.owner],
    )
  ).rows;
  return rows.map((row) => ({
    id: row.id,
    name: row.name,
    origins: row.origins,
    image: row.image,
    capacity: row.capacity,
    heartbeatAt: row.heartbeat_at
      ? new Date(row.heartbeat_at).toISOString()
      : null,
    healthy: connectorHealthy(row),
    revokedAt: row.revoked_at ? new Date(row.revoked_at).toISOString() : null,
  }));
}
// The member who last received each connector's token, by creating or rotating
// it. Older ones are missing once their audit entries are deleted.
export async function connectorTokenCreators(
  store: Pick<PostgresStore, "query" | "owner">,
) {
  const { rows } = await store.query(
    `SELECT DISTINCT ON (r.id) r.id,m.id AS "memberId",m.email
     FROM lux_workspace_audit a
     CROSS JOIN LATERAL jsonb_to_recordset(a.resources) AS r(kind text,id text,operation text)
     LEFT JOIN lux_workspace_members m ON m.owner=a.owner AND m.actor=a.actor
     WHERE a.owner=$1 AND a.outcome='succeeded'
       AND a.action IN ('POST /workspace/connectors','POST /workspace/connectors/{id}/rotate')
       AND (r.kind,r.operation) IN (('connector','create'),('connector-token','rotate'))
     ORDER BY r.id,a.id DESC`,
    [store.owner],
  );
  return new Map<string, ConnectorView["tokenCreatedBy"]>(
    rows.map(({ id, memberId, email }) => [
      id,
      memberId ? { memberId, email } : null,
    ]),
  );
}
export async function requireAgentExecution(
  store: PostgresStore,
  agent: Pick<
    Agent,
    "execution" | "connectorId" | "additionalOrigins" | "mcpTools"
  > & {
    projectId?: string;
  },
  project?: Pick<Project, "origin"> & Partial<Pick<Project, "mcps">>,
  requireHealthy = false,
) {
  if (!agent.connectorId) {
    const ready = executionCheck(agent.execution);
    ensure(ready.status === "pass", ready.detail, 503);
    return;
  }
  ensure(
    agent.execution === "local_worker",
    "A private connector requires Local worker execution.",
    409,
  );
  const row = (
    await store.query(
      "SELECT * FROM lux_connectors WHERE owner=$1 AND id=$2 AND revoked_at IS NULL",
      [store.owner, agent.connectorId],
    )
  ).rows[0];
  ensure(
    row,
    "Private connector is unavailable. Select an active connector.",
    409,
  );
  if (requireHealthy)
    ensure(
      connectorHealthy(row),
      "Private connector is offline or needs an image upgrade.",
      409,
    );
  if (!project) ensure(agent.projectId, "Choose a connector target project.");
  const target = project || (await store.get("project", agent.projectId!));
  ensure(
    connectorTargetOrigins(agent, target).every((origin) =>
      row.origins.includes(origin),
    ),
    "The private connector has not approved every target origin.",
    403,
  );
}
