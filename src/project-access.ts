import { ensure } from "./domain.ts";
import type { PostgresStore } from "./postgres.ts";

export async function requireProjectAccessIdle(
  store: PostgresStore,
  projectId: string,
) {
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
    "Stop project runs and finish cleanup before changing saved access.",
    409,
  );
}
