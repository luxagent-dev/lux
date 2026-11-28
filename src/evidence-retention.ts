import { log } from "./operational-logs.ts";
import { deleteEvidence } from "./evidence-bucket.ts";
import { database, PostgresStore } from "./postgres.ts";
import { evidenceRetentionSchema } from "./domain.ts";

export const expiredRun = `(r.data->>'state' IN ('completed','stopped','failed')
    OR (r.data->>'state'='blocked' AND r.data->>'completedAt' IS NOT NULL))
  AND COALESCE(r.data->>'completedAt',r.data->>'updatedAt',r.data->>'createdAt')::timestamptz
    + make_interval(days => COALESCE(p.days,30)) <= now()`;

export async function evidenceRetention(store: PostgresStore) {
  const result = await store.query(
    "SELECT COALESCE((SELECT days FROM lux_evidence_retention WHERE owner=$1),30)::int AS days",
    [store.owner],
  );
  return result.rows[0] as { days: number };
}

export async function saveEvidenceRetention(
  store: PostgresStore,
  input: unknown,
) {
  const { days } = evidenceRetentionSchema.parse(input);
  await store.transaction(() =>
    store.query(
      `INSERT INTO lux_evidence_retention(owner,days) VALUES($1,$2)
       ON CONFLICT(owner) DO UPDATE SET days=EXCLUDED.days`,
      [store.owner, days],
    ),
  );
  return { days };
}

export async function evidenceExpired(store: PostgresStore, runId: string) {
  const result = await store.query(
    `SELECT (${expiredRun}) AS expired FROM lux_records r
     LEFT JOIN lux_evidence_retention p ON p.owner=r.owner
     WHERE r.owner=$1 AND r.kind='run' AND r.id=$2`,
    [store.owner, runId],
  );
  return result.rows[0]?.expired === true;
}

// ponytail: five S3 deletes per dispatch bound cost; raise this if expired evidence builds up.
export async function deleteExpiredEvidence(limit = 5) {
  const candidates = await database().query(
    `SELECT e.owner,e.id,e.data->>'runId' AS run_id,e.data->'blob'->>'key' AS key
     FROM lux_records e JOIN lux_records r ON r.owner=e.owner
       AND r.kind='run' AND r.id=(e.data->>'runId')::uuid
     LEFT JOIN lux_evidence_retention p ON p.owner=e.owner
     WHERE e.kind='evidence' AND ${expiredRun}
     ORDER BY e.evidence_cleanup_attempted_at NULLS FIRST,e.sequence LIMIT $1`,
    [limit],
  );
  let deleted = 0;
  for (const row of candidates.rows) {
    const store = new PostgresStore(row.owner);
    try {
      await store.transaction(async () => {
        if (!(await evidenceExpired(store, row.run_id))) return;
        await deleteEvidence(row.owner, row.run_id, row.id, row.key);
        await store.query(
          "DELETE FROM lux_records WHERE owner=$1 AND kind='evidence' AND id=$2",
          [row.owner, row.id],
        );
        const remaining = await store.query(
          "SELECT 1 FROM lux_records WHERE owner=$1 AND kind='evidence' AND data->>'runId'=$2 LIMIT 1",
          [row.owner, row.run_id],
        );
        if (!remaining.rowCount) {
          await store.query(
            "DELETE FROM lux_trace_secrets WHERE owner=$1 AND run_id=$2",
            [row.owner, row.run_id],
          );
          await store.query(
            "DELETE FROM lux_calls WHERE owner=$1 AND run_id=$2 AND state='done'",
            [row.owner, row.run_id],
          );
          await store.query(
            "DELETE FROM lux_rpc WHERE run_id=$1 AND state IN ('done','rejected')",
            [row.run_id],
          );
        }
        deleted++;
      });
    } catch (error) {
      log.error("Evidence deletion needs another attempt.", row.id, error);
      await store.query(
        "UPDATE lux_records SET evidence_cleanup_attempted_at=now() WHERE owner=$1 AND kind='evidence' AND id=$2",
        [row.owner, row.id],
      );
    }
  }
  const replay = await database().query(
    `SELECT r.owner,r.id FROM lux_records r
     LEFT JOIN lux_evidence_retention p ON p.owner=r.owner
     WHERE r.kind='run' AND ${expiredRun}
       AND NOT EXISTS (SELECT 1 FROM lux_records e WHERE e.owner=r.owner
         AND e.kind='evidence' AND e.data->>'runId'=r.id::text)
       AND (EXISTS (SELECT 1 FROM lux_calls c WHERE c.owner=r.owner
         AND c.run_id=r.id AND c.state='done')
         OR EXISTS (SELECT 1 FROM lux_trace_secrets s WHERE s.owner=r.owner AND s.run_id=r.id)
         OR EXISTS (SELECT 1 FROM lux_rpc q WHERE q.run_id=r.id
           AND q.state IN ('done','rejected')))
     ORDER BY r.sequence LIMIT $1`,
    [limit],
  );
  for (const row of replay.rows) {
    await new PostgresStore(row.owner).query(
      "DELETE FROM lux_trace_secrets WHERE owner=$1 AND run_id=$2",
      [row.owner, row.id],
    );
    const store = new PostgresStore(row.owner);
    try {
      await store.transaction(async () => {
        if (!(await evidenceExpired(store, row.id))) return;
        const remaining = await store.query(
          "SELECT 1 FROM lux_records WHERE owner=$1 AND kind='evidence' AND data->>'runId'=$2 LIMIT 1",
          [row.owner, row.id],
        );
        if (remaining.rowCount) return;
        await store.query(
          "DELETE FROM lux_calls WHERE owner=$1 AND run_id=$2 AND state='done'",
          [row.owner, row.id],
        );
        await store.query(
          "DELETE FROM lux_rpc WHERE run_id=$1 AND state IN ('done','rejected')",
          [row.id],
        );
      });
    } catch (error) {
      log.error(
        "Stored tool result deletion needs another attempt.",
        row.id,
        error,
      );
    }
  }
  return deleted;
}
