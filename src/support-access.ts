import { admitOperatorRead } from "./operator-runs.ts";
import { ensure } from "./domain.ts";
import {
  supportAccessSchema,
  supportReadQuery,
} from "./support-access-inputs.ts";
import { recordWorkspaceAudit } from "./workspace-audit-events.ts";
import { PostgresStore } from "./postgres.ts";

// Lux support reads another account's run only while that account allows it.
//
// | Saved access                         | State | Support can read |
// | none                                 | off   | no               |
// | not revoked, expires_at in future    | on    | yes              |
// | revoked, or expires_at has passed    | ended | no               |
//
// Allowing access again moves any state to on, with a new end time.
export async function supportAccess(store: PostgresStore, runId: string) {
  await store.get("run", runId);
  const [access, reads] = await Promise.all([
    store.query(
      `SELECT created_at AS "allowedAt",expires_at AS "expiresAt",revoked_at AS "endedAt",
        CASE WHEN revoked_at IS NULL AND expires_at>now() THEN 'on' ELSE 'ended' END AS state
       FROM lux_support_access WHERE owner=$1 AND run_id=$2`,
      [store.owner, runId],
    ),
    store.query(
      `SELECT view,created_at AS at FROM lux_support_reads
       WHERE owner=$1 AND run_id=$2 ORDER BY id DESC LIMIT 100`,
      [store.owner, runId],
    ),
  ]);
  return {
    runId,
    ...(access.rows[0] || {
      state: "off",
      allowedAt: null,
      expiresAt: null,
      endedAt: null,
    }),
    // What Lux support opened, newest first.
    reads: reads.rows,
  };
}

export async function allowSupportAccess(
  store: PostgresStore,
  runId: string,
  raw: unknown,
  actor: string,
) {
  const { hours } = supportAccessSchema.parse(raw);
  await store.transaction(async () => {
    await store.get("run", runId);
    await store.query(
      `INSERT INTO lux_support_access(owner,run_id,granted_by,expires_at)
       VALUES($1,$2,$3,now()+make_interval(hours=>$4))
       ON CONFLICT(owner,run_id) DO UPDATE SET granted_by=EXCLUDED.granted_by,
         created_at=now(),expires_at=EXCLUDED.expires_at,revoked_at=NULL`,
      [store.owner, runId, actor, hours],
    );
    store.noteAuditResource("run", runId, "support access allowed");
  });
  return supportAccess(store, runId);
}

export async function endSupportAccess(store: PostgresStore, runId: string) {
  await store.transaction(async () => {
    await store.get("run", runId);
    const ended = await store.query(
      "UPDATE lux_support_access SET revoked_at=now() WHERE owner=$1 AND run_id=$2 AND revoked_at IS NULL AND expires_at>now()",
      [store.owner, runId],
    );
    if (ended.rowCount)
      store.noteAuditResource("run", runId, "support access ended");
  });
  return supportAccess(store, runId);
}

type Operator = { owner: string; scopes: string[] };
export async function listSharedRuns(store: PostgresStore, access?: Operator) {
  await admitOperatorRead(store, access);
  const { rows } = await store.query(
    `SELECT s.run_id AS "runId",s.owner,r.data->>'state' AS state,r.data->>'stopReason' AS reason,
      s.created_at AS "allowedAt",s.expires_at AS "expiresAt"
     FROM lux_support_access s JOIN lux_records r ON r.owner=s.owner AND r.kind='run' AND r.id=s.run_id
     WHERE s.revoked_at IS NULL AND s.expires_at>now() ORDER BY s.created_at DESC LIMIT 100`,
  );
  return { runs: rows };
}

// Records the read before anything is returned, then answers through the
// owner's own read of the same path, so support never sees more than they do.
export async function readSharedRun(
  store: PostgresStore,
  runId: string,
  raw: unknown,
  access: Operator | undefined,
  read: (owner: PostgresStore, path: string) => Promise<Response>,
) {
  const { view, evidenceId, ...page } = supportReadQuery.parse(raw);
  await admitOperatorRead(store, access);
  const owner = (
    await store.query(
      "SELECT owner FROM lux_support_access WHERE run_id=$1 AND revoked_at IS NULL AND expires_at>now()",
      [runId],
    )
  ).rows[0]?.owner as string | undefined;
  ensure(
    owner,
    "The run's owner has not allowed support access, or it has ended. Ask them to allow it for this run.",
    403,
  );
  const target = new PostgresStore(owner, store.pool);
  if (evidenceId)
    ensure(
      (await target.stored("evidence", evidenceId)).runId === runId,
      "Evidence not found in this run.",
      404,
    );
  await target.transaction(async () => {
    // Checked again under the owner's lock, which ending access also takes.
    const recorded = await target.query(
      `INSERT INTO lux_support_reads(owner,run_id,operator,view)
       SELECT owner,run_id,$3,$4 FROM lux_support_access
       WHERE owner=$1 AND run_id=$2 AND revoked_at IS NULL AND expires_at>now()`,
      [owner, runId, store.owner, view],
    );
    ensure(recorded.rowCount, "Support access to this run has ended.", 403);
    if (owner.startsWith("workspace:"))
      await recordWorkspaceAudit(target, {
        actor: "lux-support",
        action: `Lux support read: ${view}`,
        resourceId: runId,
      });
  });
  const query = new URLSearchParams(page);
  const path =
    view === "evidence"
      ? `/api/evidence/${evidenceId}`
      : view === "screenshot"
        ? `/api/evidence/${evidenceId}/screenshot`
        : `/api/runs/${runId}${view === "run" ? "" : `/${view}`}`;
  return read(target, `${path}${query.size ? `?${query}` : ""}`);
}
