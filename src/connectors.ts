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
    ensure(ready.status === "pass", ready.detail, 409);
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
